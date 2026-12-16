// ==UserScript==
// @name         Save Twitter/X Media to Eagle
// @name:zh-CN   Twitter/X 媒体收藏到 Eagle
// @namespace    https://github.com/Frostleaf0929/Eagle-media-collector
// @version      3.6.5
// @description  Add an Eagle button to the tweet action bar: one click saves the original video/images into Eagle. Visual settings panel, custom filename template with sequence numbers, optional categorize dialog, jump-to-Eagle links.
// @description:zh-CN  在推文操作栏加 Eagle 按钮，一键把原视频/原图存进 Eagle；可视化设置面板、自定义文件名与序号、可选分类面板、可跳转 Eagle
// @author       Frostleaf0929
// @license      MIT
// @homepageURL  https://github.com/Frostleaf0929/Eagle-media-collector
// @supportURL   https://github.com/Frostleaf0929/Eagle-media-collector/issues
// @match        https://x.com/*
// @match        https://twitter.com/*
// @match        https://fixupx.com/*
// @match        https://fxtwitter.com/*
// @match        https://vxtwitter.com/*
// @icon         data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%233B9BFF'/%3E%3Cpath d='M9 19h14l-2.5 3.2H11.5z' fill='%23fff'/%3E%3Cpath d='M12 12.5l4-4 4 4-2.2 1.6h-3.6z' fill='%23fff'/%3E%3C/svg%3E
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      localhost
// @connect      127.0.0.1
// @run-at       document-start
// ==/UserScript==

/* eslint-disable no-console */
(function () {
  "use strict";

  /* =========================== Constants & config =========================== */
  const EAGLE_API = "http://localhost:41595";
  const TAG = "[Eagle媒体]";
  const DEBUG = false;
  const VIDEO_EXTS = ["mp4", "webm", "mov", "mkv", "m4v"];
  const IMAGE_EXTS = ["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif"];
  const MAX_NAME_LEN = 126;

  const log = (...a) => { if (DEBUG) console.log(TAG, ...a); };

  // Tampermonkey may run this script in an isolated world. Hooks on `window`
  // would then never see X's own requests; use the page window when available.
  const pageWin = (function () {
    try { return (typeof unsafeWindow !== "undefined" && unsafeWindow) || window; } catch (e) { return window; }
  })();

  // Default template intentionally omits the long status id suffix.
  // Multi-file saves receive -01 / -02 suffixes (see applySeq).
  const DEFAULT_TEMPLATE = "{user-id} {full-text}";

  // Maximum wait for Eagle to finish downloading and expose the item in its library.
  // Overridable; tests shorten it to avoid a 45 second wait.
  let CONFIRM_TIMEOUT_MS = 45000;
  let CONFIRM_INTERVAL_MS = 1500;
  // Delay between submissions to avoid flooding Eagle's download queue.
  const SUBMIT_GAP_MS = 400;

  const DEFAULTS = {
    catchVideo: true,
    catchImage: true,
    catchQuoteImage: false, // allow a quoted post to receive its own button; parent saves never merge quote media
    askCategory: false,
    rememberFolder: true,
    // Default is NOT to open Eagle automatically; only the button turns green.
    // The previous default stole focus and was explicitly rejected by users.
    autoOpen: false,
    likeOnSave: false,
    nameTemplate: DEFAULT_TEMPLATE,
    lastFolderId: "",
    lastTags: "",
  };

  function getCfg(k) {
    try {
      if (typeof GM_getValue === "function") {
        const v = GM_getValue(k, undefined);
        if (v !== undefined) return v;
      } else {
        const v = localStorage.getItem("eagle_save_" + k);
        if (v !== null) return JSON.parse(v);
      }
    } catch (e) {}
    return DEFAULTS[k];
  }
  function setCfg(k, v) {
    try {
      if (typeof GM_setValue === "function") GM_setValue(k, v);
      else localStorage.setItem("eagle_save_" + k, JSON.stringify(v));
    } catch (e) {}
  }

  // One-time migration: v3.0 appended [{status-id}] to the default template.
  // Upgrade only unchanged legacy defaults; never overwrite custom templates.
  (function migrateTemplate() {
    try {
      const LEGACY_DEFAULT = "{user-id} {full-text} [{status-id}]";
      if (getCfg("nameTemplate") === LEGACY_DEFAULT) setCfg("nameTemplate", DEFAULT_TEMPLATE);
    } catch (e) {}
  })();

  /* =========================== 1. Media URL collection =========================== */

  const mediaIdToUrl = new Map();
  const imageUrlSet = new Set();
  const MAX_VIDEO_CACHE = 1500;
  const MAX_IMAGE_CACHE = 2500;
  const MAX_PAYLOAD_CHARS = 8 * 1024 * 1024;

  function isXMediaPayloadUrl(u) {
    const s = String(u || "");
    if (!s) return false;
    const xHost = /^(?:https?:)?\/\/(?:[^/]+\.)?(?:x|twitter)\.com\//i.test(s);
    const localHost = /^(?:https?:)?\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(s);
    return (xHost || localHost || s.charAt(0) === "/") && /graphql|Tweet|Timeline|Search/i.test(s);
  }

  function mediaIdOf(u) {
    if (!u) return null;
    let m = String(u).match(/amplify_video(?:_thumb)?\/(\d+)/);
    if (m) return m[1];
    m = String(u).match(/ext_tw_video(?:_thumb)?\/(\d+)/);
    if (m) return m[1];
    // X GIFs are silent mp4s at video.twimg.com/tweet_video/<id>.mp4.
    // Their ids are base64-like alphanumeric strings with uppercase letters, not hex.
    // An early [0-9a-f] regex missed ids containing T/S/A and caused GIF failures.
    m = String(u).match(/tweet_video(?:_thumb)?\/([0-9A-Za-z_-]+)/);
    if (m) return m[1];
    return null;
  }

  function imgKeyOf(u) {
    if (!u) return null;
    // Extract ids from /media/, /card_img/, and all GIF/video poster paths.
    const m = String(u).match(/(?:pbs\.twimg\.com\/(?:media|card_img|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/|pbs\.twimg\.com\/[A-Za-z0-9_]+\/)([A-Za-z0-9_-]{10,})/);
    return m ? m[1] : null;
  }

  function qualityOf(u) {
    const s = String(u);
    const m = s.match(/\/vid\/(\d+)x(\d+)\//);
    if (m) return parseInt(m[1], 10) * parseInt(m[2], 10);
    const m2 = s.match(/(\d+)x(\d+)\/[\w.-]+\.mp4/);
    if (m2) return parseInt(m2[1], 10) * parseInt(m2[2], 10);
    if (/[?&]name=orig/.test(s)) return 1e9;
    if (/[?&]name=large/.test(s)) return 1e8;
    return 0;
  }

  function isPlainMp4(u) {
    const s = String(u);
    if (!/^https?:\/\//.test(s)) return false;
    if (s.includes(".m3u8")) return false;
    if (/\/(pl|playlist)\//i.test(s)) return false;
    return /\.mp4(\?|$)/i.test(s);
  }

  function offerVideo(mediaId, url) {
    if (!mediaId || !isPlainMp4(url)) return;
    const clean = String(url).replace(/\\\//g, "/");
    const prev = mediaIdToUrl.get(mediaId);
    if (!prev || qualityOf(clean) > qualityOf(prev)) {
      if (prev) mediaIdToUrl.delete(mediaId);
      mediaIdToUrl.set(mediaId, clean);
      while (mediaIdToUrl.size > MAX_VIDEO_CACHE) mediaIdToUrl.delete(mediaIdToUrl.keys().next().value);
      log("收录视频", mediaId, clean);
      scheduleSync();
    }
  }

  // X images look like pbs.twimg.com/media/<id>?format=jpg&name=small.
  // Rewrite name= to orig, matching Eagle's built-in Twitter rule.
  //
  // Link cards use pbs.twimg.com/card_img/<id>/<name>?format=jpg&name=small.
  // Older versions only recognized /media/ and missed link-card images.
  function toOriginalImage(u) {
    if (!u) return null;
    const s = String(u).replace(/\\\//g, "/");
    const okHost = /^https?:\/\/pbs\.twimg\.com\/(media|card_img|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//.test(s);
    // Legacy fallback: accept only flat paths with a media-id-like segment,
    // excluding avatars, emoji, and other non-media images.
    const okLegacy = /^https?:\/\/pbs\.twimg\.com\/[A-Za-z0-9_]+\/[A-Za-z0-9_-]{10,}(?:[/?]|$)/.test(s) &&
      !/^https?:\/\/pbs\.twimg\.com\/(profile_images|profile_banners|emoji|hashflags|semantic_core_imgs)\//.test(s);
    if (!okHost && !okLegacy) return null;
    if (/[?&]name=orig/.test(s)) return s;
    if (/[?&]name=/.test(s)) return s.replace(/([?&]name=)[^&]*/, "$1orig");
    return s + (s.includes("?") ? "&" : "?") + "name=orig";
  }

  function offerImage(url) {
    const orig = toOriginalImage(url);
    if (!orig) return;
    if (!imgKeyOf(orig)) return;
    if (imageUrlSet.has(orig)) {
      imageUrlSet.delete(orig);
      imageUrlSet.add(orig);
      return;
    }
    imageUrlSet.add(orig);
    while (imageUrlSet.size > MAX_IMAGE_CACHE) imageUrlSet.delete(imageUrlSet.values().next().value);
    log("收录图片", orig);
    scheduleSync();
  }

  const VIDEO_URL_RE = /https?:\/\/video\.twimg\.com\/[^"'\s\\<>]+?\.mp4[^"'\s\\<>]*/g;
  const IMG_URL_RE = /https?:\/\/pbs\.twimg\.com\/(?:media|card_img|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/[^"'\s\\<>]+/g;

  function harvest(text) {
    if (!text || typeof text !== "string") return;
    if (text.length > MAX_PAYLOAD_CHARS) return;
    if (text.includes("video.twimg.com")) {
      try {
        let m;
        VIDEO_URL_RE.lastIndex = 0;
        while ((m = VIDEO_URL_RE.exec(text))) {
          const u = m[0].replace(/\\\//g, "/");
          const id = mediaIdOf(u);
          if (id) offerVideo(id, u);
        }
      } catch (e) {}
    }
    if (text.includes("pbs.twimg.com/")) {
      try {
        let m;
        IMG_URL_RE.lastIndex = 0;
        while ((m = IMG_URL_RE.exec(text))) offerImage(m[0]);
      } catch (e) {}
    }
  }

  // Install network hooks as early as possible. With @run-at document-start
  // this runs before X starts the first timeline request, so video URLs no
  // longer have to wait for a later play/scroll before the button becomes usable.
  function installNetworkHooks() {
    try {
      if (!pageWin || pageWin.__eagleMediaNetHooked_v330) return;
      const origFetch = pageWin.fetch;
      if (typeof origFetch === "function") {
        pageWin.fetch = function (...args) {
          const p = origFetch.apply(pageWin, args);
          try {
            p.then((res) => {
              try {
                const u = (res && res.url) || (args[0] && args[0].url) || String(args[0] || "");
                const ct = res && res.headers && res.headers.get && res.headers.get("content-type");
                if (!isXMediaPayloadUrl(u) || !/json/i.test(ct || "")) return;
                const len = parseInt((res.headers && res.headers.get && res.headers.get("content-length")) || "0", 10) || 0;
                if (len > MAX_PAYLOAD_CHARS) return;
                if (res.clone) res.clone().text().then(harvest).catch(() => {});
              } catch (e) {}
            }).catch(() => {});
          } catch (e) {}
          return p;
        };
      }

      const OrigXHR = pageWin.XMLHttpRequest;
      if (OrigXHR && OrigXHR.prototype) {
        const origOpen = OrigXHR.prototype.open;
        const origSend = OrigXHR.prototype.send;
        OrigXHR.prototype.open = function (method, url, ...rest) {
          this.__eagleUrl = url;
          return origOpen.call(this, method, url, ...rest);
        };
        OrigXHR.prototype.send = function (...args) {
          try {
            this.addEventListener("load", () => {
              try {
                const u = this.__eagleUrl || "";
                if (isXMediaPayloadUrl(u)) harvest(this.responseText);
              } catch (e) {}
            });
          } catch (e) {}
          return origSend.apply(this, args);
        };
      }
      pageWin.__eagleMediaNetHooked_v330 = true;
    } catch (e) {
      log("网络钩子安装失败（降级为定期扫描）", e && e.message);
    }
  }
  installNetworkHooks();

  const seenPerf = new Set();
  function scanPerformance() {
    try {
      for (const e of performance.getEntriesByType("resource") || []) {
        const n = e && e.name;
        if (!n || seenPerf.has(n)) continue;
        if (/\.mp4(\?|$)/i.test(n)) {
          seenPerf.add(n);
          while (seenPerf.size > 4000) seenPerf.delete(seenPerf.values().next().value);
          const id = mediaIdOf(n);
          if (id) offerVideo(id, n);
        } else if (/pbs\.twimg\.com\/(media|card_img|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//.test(n)) {
          seenPerf.add(n);
          while (seenPerf.size > 4000) seenPerf.delete(seenPerf.values().next().value);
          offerImage(n);
        }
      }
    } catch (e) {}
  }

  const seenScripts = new WeakSet();
  function scanScripts() {
    try {
      for (const e of document.querySelectorAll('script[type="application/json"], script:not([src])')) {
        if (seenScripts.has(e)) continue;
        const t = e.textContent;
        if (!t || t.length <= 40) continue;
        seenScripts.add(e);
        if (t.includes("video.twimg.com") || t.includes("pbs.twimg.com/")) {
          harvest(t);
        }
      }
    } catch (e) {}
  }

  function scanDomImages() {
    try {
      for (const img of document.querySelectorAll('img[src*="pbs.twimg.com/media/"], img[src*="pbs.twimg.com/card_img/"]')) {
        const src = img.getAttribute("src") || img.currentSrc;
        if (src) offerImage(src);
      }
    } catch (e) {}
  }

  /* =========================== 2. Media -> owning post =========================== */

  function uniq(arr) { return Array.from(new Set(arr.filter(Boolean))); }

  /* Resolve the semantic post root for an element. New X-web wraps an inner
     <article role="none"> in a [role="article"] container for the SAME post;
     a genuinely quoted post has its own inner article / role=article root. */
  function postRoot(node) {
    try {
      let n = node && node.nodeType === 1 ? node : (node && node.parentElement);
      let first = null;
      while (n) {
        if (n.tagName === "ARTICLE" || (n.getAttribute && n.getAttribute("role") === "article")) { first = n; break; }
        n = n.parentElement;
      }
      if (!first) return null;
      if (first.tagName === "ARTICLE") {
        const wrap = first.closest && first.closest('[role="article"]');
        if (wrap && wrap !== first && wrap.querySelector("article") === first) return wrap;
      }
      return first;
    } catch (e) { return null; }
  }

  /* True when an element belongs to a quoted post rather than the given post.
     Compare semantic post roots instead of matching one <article> layer. */
  function isInQuotedTweet(el, article) {
    const root = postRoot(article);
    const other = postRoot(el);
    return !!(root && other && root !== other);
  }

  function isNestedPostRoot(root) {
    try {
      let n = root && root.parentElement;
      while (n) {
        if (n.tagName === "ARTICLE" || (n.getAttribute && n.getAttribute("role") === "article")) return true;
        n = n.parentElement;
      }
    } catch (e) {}
    return false;
  }

  function collectPostArticles() {
    const byRoot = new Map();
    try {
      for (const el of document.querySelectorAll('article, [role="article"]')) {
        const root = postRoot(el);
        if (!root || byRoot.has(root)) continue;
        byRoot.set(root, root.tagName === "ARTICLE" ? root : (root.querySelector("article") || root));
      }
    } catch (e) {}
    const out = [];
    for (const [root, art] of byRoot) {
      if (isNestedPostRoot(root) && !quoteAllowed()) continue;
      out.push(art);
    }
    return out;
  }

  // Allow a quoted post with its own action bar to show an independent button.
  function quoteAllowed() {
    return !!getCfg("catchQuoteImage");
  }

  /* Find the first element owned by this post rather than its quoted child. */
  function ownQuery(article, selector) {
    try {
      for (const node of article.querySelectorAll(selector)) {
        if (!isInQuotedTweet(node, article)) return node;
      }
    } catch (e) {}
    return null;
  }

  const RESERVED_HANDLES = new Set([
    "home", "explore", "search", "notifications", "messages", "i", "web",
    "settings", "compose", "bookmarks", "communities", "premium", "lists",
  ]);

  function parseStatusHref(href) {
    if (!href) return null;
    const m = String(href).match(/\/([^/?#]+)\/status\/(\d+)(?:[/?#]|$)/);
    if (!m) return null;
    const handle = RESERVED_HANDLES.has(m[1].toLowerCase()) ? "" : m[1];
    return { id: m[2], handle: handle };
  }

  /* Owning post identity: { id, handle, url }.
     Accept only status links owned by this post, never quoted links or home URLs. */
  function getStatusInfo(article) {
    if (!article) return null;
    const finish = (s) => {
      if (!s || !s.id) return null;
      const handle = s.handle || "";
      return {
        id: s.id,
        handle: handle,
        url: "https://x.com/" + (handle || "i/web") + "/status/" + s.id,
      };
    };
    try {
      let fallback = null;
      for (const a of article.querySelectorAll('a[href*="/status/"]')) {
        if (isInQuotedTweet(a, article)) continue;
        const s = parseStatusHref(a.getAttribute("href"));
        if (!s) continue;
        const aid = a.id || "";
        if (a.querySelector("time") || /-time$/.test(aid)) return finish(s);
        if (!fallback) fallback = s;
      }
      if (fallback) return finish(fallback);
      // New X-web DOM: inner <article role=none> inside [role=article][data-href].
      const holder = article.closest && article.closest('[role="article"][data-href], [data-href*="/status/"]');
      if (holder) {
        const s = parseStatusHref(holder.getAttribute("data-href"));
        if (s) return finish(s);
      }
      const own = parseStatusHref(article.getAttribute && article.getAttribute("data-href"));
      if (own) return finish(own);
    } catch (e) {}
    // Fall back to the page URL only on single-post detail pages, never in timelines.
    try {
      const m = location.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:[/?#]|$)/);
      if (m) {
        const arts = document.querySelectorAll("article");
        if (arts.length <= 1 || (arts[0] && (arts[0] === article || arts[0].contains(article)))) {
          return finish({ id: m[2], handle: RESERVED_HANDLES.has(m[1].toLowerCase()) ? "" : m[1] });
        }
      }
    } catch (e) {}
    return null;
  }

  function tweetTextOf(article) {
    if (!article) return "";
    let node = ownQuery(article, '[data-testid="tweetText"]');
    if (!node) {
      // New X-web DOM (2026): the text lives in a span whose id ends in "-text"
      // and is listed in the owning [role="article"] wrapper's aria-labelledby.
      try {
        const holder = article.closest && article.closest('[role="article"][aria-labelledby]');
        if (holder) {
          for (const token of (holder.getAttribute("aria-labelledby") || "").split(/\s+/)) {
            if (!/-text$/.test(token)) continue;
            const cand = document.getElementById(token);
            if (cand && article.contains(cand)) { node = cand; break; }
          }
        }
      } catch (e) {}
    }
    if (!node) node = ownQuery(article, '[id$="-text"]');
    return node && node.textContent ? node.textContent.trim() : "";
  }

  /* Derive a GIF's mp4 URL directly from its poster.
     X GIFs live at /tweet_video/<id>.mp4 and the poster shares the same id,
     so these posts can be saved without waiting for a network response. */
  function directGifUrlFromPoster(poster) {
    const m = String(poster || "").match(/tweet_video_thumb\/([0-9A-Za-z_-]+)/);
    return m ? "https://video.twimg.com/tweet_video/" + m[1] + ".mp4" : null;
  }

  /* Resolve a <video> to a downloadable mp4, or null while the button waits. */
  function videoUrlOf(v) {
    if (!v) return null;
    const cachedVideo = (id) => {
      if (!mediaIdToUrl.has(id)) return null;
      const u = mediaIdToUrl.get(id);
      mediaIdToUrl.delete(id);
      mediaIdToUrl.set(id, u);
      return u;
    };
    try {
      const cands = [v.getAttribute("src"), v.currentSrc];
      for (const s of v.querySelectorAll("source[src]")) cands.push(s.getAttribute("src"));
      for (const raw of cands) {
        if (!raw) continue;
        const u = String(raw).replace(/\\\//g, "/");
        if (!isPlainMp4(u)) continue;
        const id = mediaIdOf(u);
        if (id) offerVideo(id, u);
        if (id && mediaIdToUrl.has(id)) return cachedVideo(id);
        return u;
      }
      const poster = v.getAttribute("poster") || "";
      const pid = mediaIdOf(poster);
      if (pid && mediaIdToUrl.has(pid)) return cachedVideo(pid);
      const direct = directGifUrlFromPoster(poster);
      if (direct && pid) {
        offerVideo(pid, direct);
        return direct;
      }
      const sid = mediaIdOf(v.currentSrc || v.getAttribute("src") || "");
      if (sid && mediaIdToUrl.has(sid)) return mediaIdToUrl.get(sid);
    } catch (e) {}
    return null;
  }

  function imagesIn(article) {
    const out = [];
    try {
      for (const img of article.querySelectorAll('img[src*="pbs.twimg.com/media/"], img[src*="pbs.twimg.com/card_img/"]')) {
        if (isInQuotedTweet(img, article)) continue;
        const orig = toOriginalImage(img.getAttribute("src") || img.currentSrc || "");
        if (orig) out.push(orig);
      }
    } catch (e) {}
    return uniq(out);
  }

  /* Current media state for a post:
     targets = resolved items ready for Eagle;
     pending = unresolved videos that still show a waiting button;
     hasMedia = whether a button should appear under catchVideo/catchImage. */
  function collectMedia(article) {
    const targets = [];
    let pending = 0;
    if (!article) return { targets: targets, pending: 0, hasMedia: false };
    if (getCfg("catchVideo")) {
      const unresolvedKeys = new Set();
      try {
        let idx = 0;
        for (const v of article.querySelectorAll("video")) {
          if (isInQuotedTweet(v, article)) continue;
          const url = videoUrlOf(v);
          if (url) {
            targets.push({ type: "video", url: url });
          } else {
            const pid = mediaIdOf(v.getAttribute("poster") || "") || mediaIdOf(v.currentSrc || "");
            const key = pid || ("anon:" + (v.getAttribute("src") || idx));
            idx++;
            if (!unresolvedKeys.has(key)) {
              unresolvedKeys.add(key);
              pending++;
            }
          }
        }
      } catch (e) {}
    }
    if (getCfg("catchImage")) {
      for (const u of imagesIn(article)) targets.push({ type: "image", url: u });
    }
    const seen = new Set();
    const out = [];
    for (const t of targets) {
      const k = t.type + ":" + t.url;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
    return { targets: out, pending: pending, hasMedia: out.length > 0 || pending > 0 };
  }

  function collectTargets(article) {
    return collectMedia(article).targets;
  }

  function findLikeButton(article) {
    const bar = findActionBar(article);
    if (!bar) return null;
    try {
      const marked = bar.querySelector('[data-engagement-action="like"]');
      if (marked && !isInQuotedTweet(marked, article)) {
        const el = marked.matches("button,a") ? marked : marked.querySelector("button,a");
        if (el && !isInQuotedTweet(el, article)) return el;
      }
      for (const el of bar.querySelectorAll("button,a")) {
        if (isInQuotedTweet(el, article)) continue;
        const testid = el.getAttribute("data-testid") || "";
        if (testid === "like" || testid === "unlike") return el;
        const l = ((el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "")).toLowerCase();
        if (/(^|\s)(like|unlike|liked)(\s|$)|喜欢|喜歡|点赞|點讚|讚好|いいね|좋아요|me gusta|j.aime|gefällt mir/.test(l)) return el;
      }
    } catch (e) {}
    return null;
  }

  function isLikeActive(btn) {
    if (!btn) return false;
    try {
      if (btn.matches && btn.matches('[data-testid="unlike"]')) return true;
      if (btn.getAttribute("aria-pressed") === "true") return true;
      const l = ((btn.getAttribute("aria-label") || "") + " " + (btn.getAttribute("title") || "")).toLowerCase();
      return /unlike|remove like|取消喜欢|收回喜欢|已喜欢|已讚|已赞|いいねを取り消す|좋아요 취소|no me gusta|je n.aime plus|gefällt mir nicht mehr/.test(l);
    } catch (e) { return false; }
  }

  function likeCurrentPost(article) {
    try {
      const btn = findLikeButton(article);
      if (!btn) return "missing";
      if (isLikeActive(btn)) return "already";
      btn.click();
      return "clicked";
    } catch (e) { return "failed"; }
  }

  /* =========================== 3. Eagle API =========================== */

  function gm(method, url, opts) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== "function") return reject(new Error("no GM_xmlhttpRequest"));
      GM_xmlhttpRequest({
        method, url,
        headers: (opts && opts.headers) || {},
        data: opts && opts.data,
        timeout: 60000,
        onload: (r) => resolve(r),
        onerror: () => reject(new Error("网络错误")),
        ontimeout: () => reject(new Error("超时")),
      });
    });
  }

  async function apiGet(path) {
    const url = EAGLE_API + path;
    if (typeof GM_xmlhttpRequest === "function") {
      const r = await gm("GET", url, { headers: { Accept: "application/json" } });
      if (r.status >= 200 && r.status < 300) {
        try { return JSON.parse(r.responseText); } catch (e) { return null; }
      }
      throw new Error("HTTP " + r.status);
    }
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    return res.json();
  }

  async function apiPost(path, obj) {
    const url = EAGLE_API + path;
    const body = JSON.stringify(obj);
    if (typeof GM_xmlhttpRequest === "function") {
      const r = await gm("POST", url, { headers: { "Content-Type": "application/json" }, data: body });
      if (r.status >= 200 && r.status < 300) {
        try { return JSON.parse(r.responseText); } catch (e) { return { status: "success" }; }
      }
      throw new Error("Eagle 返回 HTTP " + r.status + " " + String(r.responseText || "").slice(0, 160));
    }
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    return res.json();
  }

  function saveToEagle(url, name, extra, article) {
    const art = article || null;
    const status = art ? getStatusInfo(art) : null;
    const website = status && status.url ? status.url : "";
    // `notification: true` makes Eagle send its own native "download complete"
    // notification (the same channel the official extension uses when dragging).
    const payload = { url: url, name: name, notification: true };
    if (website) payload.website = website;
    else log("来源链接缺失：未识别到当前帖子的状态链接");
    if (extra && extra.folderId) payload.folderId = extra.folderId;
    if (extra && extra.tags && extra.tags.length) payload.tags = extra.tags;
    // Direct clicks used to send no annotation at all. Save the tweet text as
    // the Eagle note; an explicit note typed in the category panel still wins.
    const annotation = (extra && extra.annotation) || (art ? tweetTextOf(art) : "");
    if (annotation) payload.annotation = annotation;
    return apiPost("/api/item/addFromURL", payload);
  }

  /* =========================== 4. Naming templates =========================== */

  function sanitizeNamePart(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").replace(/[\\/:*?"<>|]/g, "_").trim();
  }
  const pad2 = (n) => (n < 10 ? "0" : "") + n;
  function fmtDateTime(d) {
    if (!d || isNaN(d.getTime())) return "";
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
      "_" + pad2(d.getHours()) + "-" + pad2(d.getMinutes());
  }

  function metaForArticle(article, mediaUrl) {
    const meta = {
      "user-name": "", "user-id": "", "status-id": "", "date-time": "",
      "full-text": "", "file-name": "", "file-type": "",
    };
    const status = getStatusInfo(article);
    if (status) {
      meta["status-id"] = status.id;
      meta["user-id"] = status.handle || "";
    }
    try {
      if (article) {
        // First look for a handle in the author block; fall back to the first
        // plain /handle link that belongs to this tweet (not its quoted tweet).
        let fromName = "";
        const nameEl = ownQuery(article, '[data-testid="User-Name"]');
        const authorBox = nameEl || ownQuery(article, '[id$="-author"]');
        if (authorBox) {
          for (const a of authorBox.querySelectorAll('a[href^="/"]')) {
            if (isInQuotedTweet(a, article)) continue;
            const h = a.getAttribute("href") || "";
            const m = h.match(/^\/([A-Za-z0-9_]+)$/);
            if (m && !RESERVED_HANDLES.has(m[1].toLowerCase())) { fromName = m[1]; break; }
          }
        }
        if (!fromName) {
          for (const a of article.querySelectorAll('a[href^="/"]')) {
            if (isInQuotedTweet(a, article)) continue;
            const h = a.getAttribute("href") || "";
            const m = h.match(/^\/([A-Za-z0-9_]+)$/);
            if (m && !RESERVED_HANDLES.has(m[1].toLowerCase())) { fromName = m[1]; break; }
          }
        }
        if (fromName) meta["user-id"] = fromName;

        const timeEl = ownQuery(article, "time[datetime]");
        if (timeEl) meta["date-time"] = fmtDateTime(new Date(timeEl.getAttribute("datetime")));
        meta["full-text"] = tweetTextOf(article);
        if (authorBox && authorBox.textContent) {
          let s = "";
          try {
            const nameNode = authorBox.querySelector('div[dir="auto"]');
            if (nameNode && nameNode.textContent) s = nameNode.textContent.trim();
          } catch (e) {}
          if (!s) s = authorBox.textContent.trim();
          if (meta["user-id"]) {
            const uid = meta["user-id"].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            s = s.replace(new RegExp("\\s*@" + uid + "[\\s\\S]*$"), "").trim();
          }
          s = s.replace(/^[·\s]+/, "");
          meta["user-name"] = s;
        }
      }
    } catch (e) {}

    if (!meta["status-id"]) {
      // Last resort for non-tweet pages/mirrors without status anchors: keep the
      // old media-id fallback so something deterministic still lands in the name.
      const mid = (function () {
        try {
          for (const v of article ? article.querySelectorAll("video") : []) {
            if (isInQuotedTweet(v, article)) continue;
            const id = mediaIdOf(v.getAttribute("poster") || "") || mediaIdOf(v.getAttribute("src") || "");
            if (id) return id;
          }
        } catch (e) {}
        const vals = Array.from(mediaIdToUrl.keys()).filter(Boolean);
        return vals.length ? vals[vals.length - 1] : "";
      })();
      meta["status-id"] = mid || "";
    }

    if (mediaUrl) {
      try {
        const p = String(mediaUrl).split("?")[0];
        const base = p.split("/").pop() || "";
        const m = base.match(/^(.*)\.([A-Za-z0-9]+)$/);
        meta["file-name"] = m ? m[1] : base;
        meta["file-type"] = m ? m[2].toLowerCase() : (/pbs\.twimg\.com/.test(mediaUrl) ? "jpg" : "");
      } catch (e) {}
    }

    if (!meta["full-text"]) {
      let s = (document.title || "").replace(/\s*[/|]\s*X\s*$/, "").replace(/^\(\d+\)\s*/, "");
      if (meta["user-id"]) s = s.replace(new RegExp("^@?" + meta["user-id"] + "\\s*"), "");
      meta["full-text"] = s.replace(/^\([^)]*\)\s*/, "").trim();
    }
    return meta;
  }

  function renderTemplate(tpl, meta) {
    let out = String(tpl || DEFAULT_TEMPLATE);
    out = out.replace(/\{([\w-]+)\}/g, (w, key) => {
      const v = meta[key];
      return v === undefined || v === null ? "" : String(v);
    });
    out = sanitizeNamePart(out)
      .replace(/\s*\[\s*\]/g, "")
      .replace(/\s*\(\s*\)/g, "")
      .replace(/\s{2,}/g, " ")
      .replace(/^[\s\-_·]+|[\s\-_·]+$/g, "")
      .trim();
    if (out.length > MAX_NAME_LEN) out = out.slice(0, MAX_NAME_LEN).trim();
    return out || "twitter media";
  }

  function buildName(article, mediaUrl) {
    return renderTemplate(getCfg("nameTemplate") || DEFAULT_TEMPLATE, metaForArticle(article, mediaUrl));
  }

  // Add name-01, name-02 suffixes when a post has multiple media.
  // Keep single-item names clean without a suffix.
  function applySeq(name, index, total, digits) {
    if (!total || total <= 1) return name;
    const width = digits || String(total).length;
    const n = String(index + 1).padStart(Math.max(2, width), "0");
    return name + "-" + n;
  }

  /* =========================== 5. Dedupe & saving =========================== */

  const savedIds = new Set();
  const library = {
    loaded: false,
    loading: null,
    refreshing: null,
    lastRefresh: 0,
    items: new Map(),        // item key -> item
    mediaItems: new Map(),   // media key -> item (only if Eagle kept a media URL)
    nameItems: new Map(),    // normalized name (without leading @) -> item
    status: new Map(),       // tweet status id -> Map<item key, item>
    nextPage: 0,
    hasMore: false,
    loadingMore: null,
    hydrateTimer: null,
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function mediaKey(u) {
    const v = mediaIdOf(u);
    if (v) return "v:" + v;
    const i = imgKeyOf(u);
    if (i) return "i:" + i;
    return null;
  }

  function statusIdOfUrl(u) {
    if (!u) return null;
    const m = String(u).match(/\/(?:status|statuses)\/(\d+)(?:[/?#]|$)/);
    return m ? m[1] : null;
  }

  // Eagle stores `website` in item.url (not the media URL), so:
  //   - plugin saves now carry the canonical tweet link -> indexed by status id
  //   - official drag saves carry the same kind of tweet link -> also by status id
  //   - legacy plugin saves (url = x.com/home) -> indexed by normalized file name
  //   - any items whose url really is a media URL -> indexed by media id as before
  function normalizeNameKey(s) {
    return nameForMatch(s).replace(/^@+/, "");
  }

  function itemKeyOf(it, nameKey) {
    if (it && it.id) return String(it.id);
    return [nameKey || "", String((it && it.url) || ""), String((it && it.size) || ""), String((it && it.btime) || "")].join("|");
  }

  function indexItem(it) {
    if (!it) return null;
    const nm = normalizeNameKey(it.name);
    const key = itemKeyOf(it, nm);
    // Keep only the fields needed for exact membership checks and opening.
    // Full Eagle records (annotations, paths, sizes, etc.) stay out of RAM.
    const rec = { id: it.id, name: it.name || "", url: it.url || "" };
    library.items.set(key, rec);
    if (nm) library.nameItems.set(nm, rec);
    const mk = mediaKey(rec.url);
    if (mk) library.mediaItems.set(mk, rec);
    const sid = statusIdOfUrl(rec.url);
    if (sid) {
      let m = library.status.get(sid);
      if (!m) { m = new Map(); library.status.set(sid, m); }
      m.set(key, rec);
    }
    return rec;
  }

  // Eagle's `offset` is a PAGE index (it does `items.slice(limit * offset)`), not
  // an item offset. Passing an item count here silently returned page 0 only and
  // left every item beyond the first 1000 invisible to saved-state detection.
  async function fetchLibraryPage(page, limit) {
    const res = await apiGet("/api/item/list?limit=" + limit + "&offset=" + page + "&orderBy=CREATEDATE");
    return (res && res.data) || [];
  }

  async function loadLibraryIndex() {
    if (library.loaded) return;
    if (library.loading) return library.loading;
    library.loading = (async () => {
      try {
        const limit = 1000;
        // First page gives fast first paint. Remaining pages hydrate on idle
        // callbacks to a complete lightweight index; hidden tabs pause.
        const arr = await fetchLibraryPage(0, limit);
        for (const it of arr) { try { indexItem(it); } catch (e) {} }
        library.nextPage = 1;
        library.hasMore = arr.length === limit;
        library.loaded = true;
        library.lastRefresh = Date.now();
        log("库索引完成，条目", library.items.size, "推文", library.status.size);
      } catch (e) {
        log("库索引失败（判重降级）", e.message);
      } finally {
        library.loading = null;
        syncAllButtons();
        if (library.hasMore) scheduleLibraryHydration(50);
      }
    })();
    return library.loading;
  }

  async function loadNextLibraryPage() {
    if (document.hidden || !library.loaded || !library.hasMore ||
        library.loading || library.loadingMore || library.refreshing) return;
    library.loadingMore = (async () => {
      try {
        const arr = await fetchLibraryPage(library.nextPage, 1000);
        for (const it of arr) { try { indexItem(it); } catch (e) {} }
        library.nextPage++;
        if (arr.length < 1000) library.hasMore = false;
        if (arr.length) scheduleButtonSync();
      } catch (e) {} finally { library.loadingMore = null; }
    })();
    await library.loadingMore;
    scheduleLibraryHydration(120);
  }

  let librarySyncTimer = null;

  function scheduleButtonSync() {
    if (librarySyncTimer != null) return;
    librarySyncTimer = setTimeout(() => { librarySyncTimer = null; syncAllButtons(); }, 250);
  }

  function scheduleLibraryHydration(delay) {
    if (document.hidden || library.hydrateTimer != null || !library.loaded || !library.hasMore) return;
    const wait = delay == null ? 120 : delay;
    const schedule = (typeof requestIdleCallback === "function")
      ? (cb) => requestIdleCallback(cb, { timeout: 1500 })
      : (cb) => setTimeout(cb, wait);
    library.hydrateTimer = schedule(() => {
      library.hydrateTimer = null;
      loadNextLibraryPage().catch(() => {});
    });
    // requestIdleCallback returns a number, not a timer handle; the guard above
    // treats any non-null value as pending and the callback clears it.
  }

  // Explicit history lookup when the user tries to save while background
  // indexing is still incomplete. Background hydration continues to full.
  async function hydrateForSaved(article, media) {
    if (!library.loaded || !library.hasMore || !media.targets.length) return false;
    for (let guard = 0; guard < 30 && library.hasMore; guard++) {
      if (document.hidden) break;
      while (library.loadingMore || library.refreshing) await sleep(30);
      if (!library.hasMore) break;
      await loadNextLibraryPage();
      if (isArticleSaved(article, media)) return true;
    }
    return isArticleSaved(article, media);
  }

  // Cheap incremental refresh: only the newest items, used on a timer / focus
  // so saves made by the official drag-and-drop extension turn the button green.
  async function refreshLibrary(limit) {
    if (library.loading) return library.loading;
    if (!library.loaded) return loadLibraryIndex();
    if (library.refreshing) return library.refreshing;
    library.refreshing = (async () => {
      try {
        const arr = await fetchLibraryPage(0, Math.min(limit || 100, 500));
        for (const it of arr) { try { indexItem(it); } catch (e) {} }
        library.lastRefresh = Date.now();
      } catch (e) {}
      finally { library.refreshing = null; }
    })();
    return library.refreshing;
  }

  function isArticleSaved(article, media) {
    if (!media || !media.targets || !media.targets.length) return false;
    const expected = media.targets.length + (media.pending || 0);
    const keys = media.targets.map((t) => mediaKey(t.url));
    if (keys.length && keys.every((k) => k && (savedIds.has(k) || library.mediaItems.has(k)))) return true;

    const status = getStatusInfo(article);
    if (status && status.id) {
      const m = library.status.get(status.id);
      if (m && m.size >= expected) return true;
    }
    if (!media.pending) {
      try {
        const names = media.targets.map((t, i) =>
          normalizeNameKey(applySeq(buildName(article, t.url), i, media.targets.length)));
        if (names.length && names.every((n) => n && library.nameItems.has(n))) return true;
      } catch (e) {}
    }
    return false;
  }

  function itemMatches(it, key, wantName) {
    if (!it) return false;
    // 1) Compare media ids when the URL contains one.
    if (key && it.url && mediaKey(it.url) === key) return true;
    // 2) Fall back to normalized names when Eagle stores the site URL.
    const n = nameForMatch(it.name);
    const w = nameForMatch(wantName);
    if (!n || !w) return false;
    if (n === w) return true;
    // Official drag titles use "@handle text"; plugin names omit the leading @.
    const nn = n.replace(/^@+/, "");
    const wn = w.replace(/^@+/, "");
    if (nn && nn === wn) return true;
    if (n.startsWith(w) && /^-\d{2,3}$/.test(n.slice(w.length))) return true;
    return !!nn && nn.startsWith(wn) && /^-\d{2,3}$/.test(nn.slice(wn.length));
  }

  async function findByKeyOrName(key, wantName) {
    if (key && library.mediaItems.has(key)) return library.mediaItems.get(key);
    const nk = normalizeNameKey(wantName);
    if (nk && library.nameItems.has(nk)) return library.nameItems.get(nk);
    try {
      const res = await apiGet("/api/item/list?limit=80&orderBy=CREATEDATE");
      for (const it of (res && res.data) || []) {
        if (itemMatches(it, key, wantName)) { indexItem(it); return it; }
      }
    } catch (e) {}
    return null;
  }

  function nameForMatch(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim().toLowerCase();
  }

  /* =========================== 6. Styles =========================== */

  const CSS = `
.eagle-bar-wrap{ display:inline-flex; align-items:center; justify-content:flex-start; flex:0 0 auto; align-self:center; height:var(--eagle-slot-h,31px); width:var(--eagle-run-width,auto); line-height:0; margin:0; padding:0; gap:0; overflow:visible; }
/* Grok may sit ~6px high because its link/button uses inline baseline alignment.
   Only touch action rows that contain an Eagle wrapper; center that Grok control
   without changing sizes, spacing, or other icons. */
div[role="group"]:has(.eagle-bar-wrap){ align-items:center; }
div[role="group"]:has(.eagle-bar-wrap) :is([data-engagement-action="grok"]:not(.contents), button[aria-label*="Grok" i], a[aria-label*="Grok" i], a[href*="/i/grok"], a[href*="/grok"], [data-testid*="grok" i]:not(.contents)){
  display:inline-flex; align-items:center; justify-content:center; align-self:center;
  line-height:1; vertical-align:middle;
}
div[role="group"]:has(.eagle-bar-wrap) :is([data-engagement-action="grok"]:not(.contents), button[aria-label*="Grok" i], a[aria-label*="Grok" i], a[href*="/i/grok"], a[href*="/grok"], [data-testid*="grok" i]:not(.contents)) svg{
  display:block; margin-top:0; margin-bottom:0; vertical-align:middle;
}
.eagle-bar-btn{
  position:relative;
  display:inline-flex; align-items:center; justify-content:center;
  width:var(--eagle-slot-w,31px); height:var(--eagle-slot-h,31px);
  padding:0; margin:0; border:0; border-radius:9999px; box-sizing:border-box;
  background:transparent; color:var(--x-fg-secondary,#536471); cursor:pointer; flex:0 0 auto;
  --eagle-tone:var(--x-fg-brand,#1D9BF0);
  transition:color .15s;
  -webkit-tap-highlight-color:transparent;
}
.eagle-bar-btn + .eagle-bar-btn{ margin-left:var(--eagle-gap,0px); }
.eagle-bar-btn::before{
  content:""; position:absolute; left:50%; top:50%;
  width:var(--eagle-ring-size,var(--eagle-slot-w,31px)); height:var(--eagle-ring-size,var(--eagle-slot-w,31px));
  transform:translate(-50%,-50%); border-radius:9999px; background-color:transparent;
  transition:background-color .15s; pointer-events:none; z-index:0;
}
.eagle-bar-btn:hover,.eagle-bar-btn:focus-visible,.eagle-bar-btn.eagle-tip-show{ color:var(--eagle-tone); z-index:20; }
.eagle-bar-btn:hover::before,.eagle-bar-btn:focus-visible::before{ background-color:rgba(29,155,240,.10); background-color:color-mix(in srgb,var(--eagle-tone) 10%,transparent); }
.eagle-bar-btn:focus-visible{ outline:2px solid var(--eagle-tone); outline-offset:2px; }
.eagle-bar-btn svg{ position:relative; z-index:1; width:var(--eagle-icon,18.75px); height:var(--eagle-icon,18.75px); display:block; fill:currentColor; }
.eagle-bar-btn.eagle-saved{ color:var(--x-fg-success,#00BA7C); --eagle-tone:var(--x-fg-success,#00BA7C); }
.eagle-bar-btn.eagle-busy{ color:var(--x-fg-warning,#F7B928); --eagle-tone:var(--x-fg-warning,#F7B928); }
.eagle-bar-btn.eagle-pending{ color:var(--x-fg-brand,#1D9BF0); }
.eagle-bar-btn.eagle-fail{ color:var(--x-fg-destructive,#F4212E); --eagle-tone:var(--x-fg-destructive,#F4212E); }
.eagle-bar-btn.eagle-waiting{ color:var(--x-fg-secondary,#536471); --eagle-tone:var(--x-fg-brand,#1D9BF0); }
.eagle-bar-btn:hover.eagle-waiting{ color:var(--x-fg-brand,#1D9BF0); }
.eagle-bar-btn.eagle-checking{ color:var(--x-fg-secondary,#536471); --eagle-tone:var(--x-fg-brand,#1D9BF0); }
.eagle-bar-btn:hover.eagle-checking{ color:var(--x-fg-brand,#1D9BF0); }
.eagle-tip-bubble{
  position:fixed; z-index:2147483600; pointer-events:none; opacity:0;
  transform:translateY(-2px); transition:opacity .12s ease,transform .12s ease;
  width:max-content; max-width:min(260px,calc(100vw - 16px));
  padding:calc(var(--spacing,4px) * 1) calc(var(--spacing,4px) * 2);
  border-radius:calc(var(--spacing,4px) * 1.5);
  background:var(--x-tooltip-bg,#0f1419); color:var(--x-tooltip-fg,#fff);
  font-family:var(--x-font-sans,TwitterChirp,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif);
  font-weight:500;
  font-size:calc(11px * var(--x-font-scale,1));
  line-height:calc(16px * var(--x-font-scale,1));
  white-space:normal; overflow-wrap:anywhere; text-align:center;
  box-shadow:0 2px 8px rgba(0,0,0,.18);
}
.eagle-tip-bubble.show{ opacity:1; transform:translateY(0); }

/* ===== Panels: category dialog keeps Eagle's light card; settings uses XDS tokens =====
   Use the maximum 32-bit z-index and !important on key overrides.
   X layers high z-index surfaces, so weak overrides make panels appear missing. */
.eagle-panel-mask{
  position:fixed !important; inset:0 !important; top:0 !important; left:0 !important;
  width:100vw !important; height:100vh !important;
  background:rgba(0,0,0,.45) !important;
  z-index:2147483647 !important;
  display:flex !important; align-items:center !important; justify-content:center !important;
  font:13px/1.6 system-ui,"Segoe UI","Microsoft YaHei",sans-serif !important;
  direction:ltr !important;
}
.eagle-panel{
  width:560px; max-width:94vw; max-height:88vh; overflow:auto;
  background:#fff !important; color:#1a1a1a !important; border-radius:14px;
  box-shadow:0 20px 60px rgba(0,0,0,.35);
  text-align:left !important;
}
.eagle-panel-head{ display:flex; align-items:center; gap:10px; padding:16px 20px 10px; font-size:16px; font-weight:600; }
.eagle-panel-head svg{ width:20px; height:20px; flex:0 0 auto; }
.eagle-panel-body{ padding:4px 16px 18px; }
.eagle-card{ border:1px solid #e6e6e6; border-radius:12px; padding:14px 16px; margin-bottom:14px; background:#fafafa; }
.eagle-panel-body > .eagle-card:last-child{ margin-bottom:0; }
.eagle-card-title{ font-size:13px; color:#666; margin-bottom:10px; }
.eagle-seg{ display:flex; gap:10px; }
.eagle-seg-item{
  flex:1; border:1px solid #e0e0e0; border-radius:10px; background:#fff;
  padding:10px 8px; text-align:center; cursor:pointer; transition:all .15s;
  display:flex; flex-direction:column; align-items:center; gap:6px;
}
.eagle-seg-item:hover{ border-color:#c9d9ee; }
.eagle-seg-item.on{ border-color:#3B9BFF; box-shadow:0 0 0 1px #3B9BFF inset; color:#3B9BFF; }
.eagle-seg-item .ico{ width:40px; height:30px; display:block; }
.eagle-seg-item .lbl{ font-size:12.5px; }
.eagle-row{ display:flex; align-items:flex-start; gap:14px; padding:11px 0; border-top:1px solid #ececec; }
.eagle-card .eagle-row:first-child{ border-top:0; padding-top:2px; }
.eagle-row .txt{ flex:1; min-width:0; }
.eagle-row .ttl{ font-size:13.5px; font-weight:600; color:#1a1a1a; }
.eagle-row .desc{ font-size:12.5px; color:#8a8a8a; margin-top:2px; }
.eagle-switch{ position:relative; width:44px; height:24px; flex:0 0 auto; margin-top:1px; }
.eagle-switch input{ opacity:0; width:0; height:0; position:absolute; }
.eagle-switch .slider{ position:absolute; inset:0; background:#d8d8d8; border-radius:999px; transition:background .2s; cursor:pointer; }
.eagle-switch .slider::before{
  content:""; position:absolute; width:18px; height:18px; left:3px; top:3px;
  background:#fff; border-radius:50%; transition:transform .2s; box-shadow:0 1px 3px rgba(0,0,0,.25);
}
.eagle-switch input:checked + .slider{ background:#3B9BFF; }
.eagle-switch input:checked + .slider::before{ transform:translateX(20px); }
.eagle-switch input:focus-visible + .slider{ outline:2px solid var(--x-fg-brand,#1D9BF0); outline-offset:2px; }
.eagle-tpl{
  width:100%; box-sizing:border-box; border:1px solid #dcdcdc; border-radius:9px;
  padding:calc(var(--spacing,4px) * 2.5) calc(var(--spacing,4px) * 3);
  font:13px/20px Consolas,monospace; color:#1a1a1a; background:#fff;
  resize:vertical; min-height:56px; outline:none;
}
.eagle-tpl:focus{ border-color:#3B9BFF; }
.eagle-ph{ display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
.eagle-ph span,.eagle-ph button{
  border:1px solid #d5e3f5; background:#f2f7ff; color:#3B6FB5;
  border-radius:999px; padding:4px 12px; font-family:inherit; font-size:12px; line-height:16px; font-weight:400; cursor:pointer;
}
.eagle-ph span:hover,.eagle-ph button:hover{ background:#e3eeff; border-color:#3B9BFF; }
.eagle-preview{
  margin-top:10px; background:#f5f5f5; border:1px solid #e6e6e6; border-radius:9px;
  padding:9px 11px; font:12.5px/1.55 Consolas,monospace; color:#2b6cb0; word-break:break-all;
}
.eagle-panel-foot{ display:flex; justify-content:space-between; align-items:center; gap:10px; padding:12px 20px 16px; border-top:1px solid #eee; }
.eagle-panel-foot .hint{ font-size:12px; color:#8a8a8a; }
.eagle-btn{ border-radius:9px; padding:9px 20px; font:13px/1 inherit; cursor:pointer; border:1px solid transparent; }
.eagle-btn.primary{ background:#3B9BFF; color:#fff; }
.eagle-btn.primary:hover{ background:#2f8ce8; }
.eagle-btn.ghost{ background:#fff; color:#555; border-color:#dcdcdc; }
.eagle-btn.ghost:hover{ border-color:#bbb; color:#222; }

/* Settings dialog only: XDS-style surface, type scale, spacing and controls.
   Category dialog keeps its existing Eagle-light card layout. */
.eagle-settings-mask{ background:rgba(0,0,0,.5) !important; backdrop-filter:blur(2px); }
.eagle-panel.eagle-settings{
  width:560px; max-width:94vw; max-height:88vh; border-radius:16px;
  background:var(--x-modal-bg,var(--x-bg-primary,#fff)) !important;
  color:var(--x-fg-primary,#0f1419) !important;
  border:1px solid var(--x-border-divider,rgba(128,128,128,.22));
  font-family:var(--x-font-sans,TwitterChirp,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif) !important;
  font-size:14px; line-height:20px;
  box-shadow:0 16px 48px rgba(0,0,0,.28);
}
.eagle-panel.eagle-settings.eagle-settings-dark{
  --x-bg-primary:#000; --x-modal-bg:#000;
  --x-fg-primary:#e7e9ea; --x-fg-secondary:#8b98a5;
  --x-border-divider:#2f3336; --x-border-hover:#536471; --x-border-active:#8b98a5;
  --x-bg-tertiary:#16181c;
  background:#000 !important; color:#e7e9ea !important;
}
.eagle-settings .eagle-panel-head{ gap:8px; padding:calc(var(--spacing,4px) * 5) calc(var(--spacing,4px) * 6) calc(var(--spacing,4px) * 2); font-size:18px; line-height:24px; font-weight:800; color:var(--x-fg-primary,#0f1419); }
.eagle-settings .eagle-panel-head svg{ width:22px; height:22px; flex:0 0 auto; color:var(--x-fg-primary,#0f1419); }
.eagle-settings .eagle-panel-body{ display:flex; flex-direction:column; gap:calc(var(--spacing,4px) * 3); padding:calc(var(--spacing,4px) * 2) calc(var(--spacing,4px) * 6) calc(var(--spacing,4px) * 5); }
.eagle-settings .eagle-card{ margin:0; padding:calc(var(--spacing,4px) * 4); border:1px solid var(--x-border-divider,rgba(128,128,128,.22)); border-radius:12px; background:transparent; }
.eagle-settings .eagle-card-title{ margin:0 0 calc(var(--spacing,4px) * 2); font-size:13px; line-height:18px; font-weight:700; color:var(--x-fg-secondary,#536471); }
.eagle-settings .eagle-seg{ gap:calc(var(--spacing,4px) * 2); }
.eagle-settings .eagle-seg-item{ gap:calc(var(--spacing,4px) * 2); padding:calc(var(--spacing,4px) * 3) calc(var(--spacing,4px) * 2); border:1px solid var(--x-border-hover,rgba(128,128,128,.28)); border-radius:10px; background:transparent; color:var(--x-fg-secondary,#536471); transition:border-color .15s,background-color .15s,color .15s; }
.eagle-settings .eagle-seg-item:hover{ border-color:var(--x-fg-brand,#1D9BF0); background:rgba(29,155,240,.05); background:color-mix(in srgb,var(--x-fg-brand,#1D9BF0) 5%,transparent); }
.eagle-settings .eagle-seg-item.on{ border-color:var(--x-fg-brand,#1D9BF0); box-shadow:0 0 0 1px var(--x-fg-brand,#1D9BF0) inset; background:rgba(29,155,240,.08); background:color-mix(in srgb,var(--x-fg-brand,#1D9BF0) 8%,transparent); color:var(--x-fg-brand,#1D9BF0); }
.eagle-settings .eagle-seg-item .lbl{ font-size:12px; line-height:16px; font-weight:600; }
.eagle-settings .eagle-row{ gap:calc(var(--spacing,4px) * 3); padding:calc(var(--spacing,4px) * 3) 0; border-top:1px solid var(--x-border-divider,rgba(128,128,128,.18)); }
.eagle-settings .eagle-card .eagle-row:first-child{ padding-top:0; border-top:0; }
.eagle-settings .eagle-card .eagle-row:last-child{ padding-bottom:0; }
.eagle-settings .eagle-row .ttl{ font-size:14px; line-height:20px; font-weight:600; color:var(--x-fg-primary,#0f1419); }
.eagle-settings .eagle-row .desc{ margin-top:var(--spacing,4px); font-size:12px; line-height:18px; color:var(--x-fg-secondary,#536471); }
.eagle-settings .eagle-switch{ width:44px; height:24px; margin-top:0; }
.eagle-settings .eagle-switch .slider{ background:var(--x-border-active,rgba(128,128,128,.35)); }
.eagle-settings .eagle-switch input:checked + .slider{ background:var(--x-fg-brand,#1D9BF0); }
.eagle-settings .eagle-tpl{ width:100%; box-sizing:border-box; min-height:72px; padding:calc(var(--spacing,4px) * 2.5) calc(var(--spacing,4px) * 3); border:1px solid var(--x-border-hover,rgba(128,128,128,.35)); border-radius:10px; background:transparent; color:var(--x-fg-primary,#0f1419); font:13px/20px Consolas,monospace; outline:none; resize:vertical; }
.eagle-settings .eagle-tpl:focus{ border-color:var(--x-fg-brand,#1D9BF0); box-shadow:0 0 0 1px var(--x-fg-brand,#1D9BF0); }
.eagle-settings .eagle-ph{ display:flex; flex-wrap:wrap; gap:calc(var(--spacing,4px) * 2); margin-top:calc(var(--spacing,4px) * 2.5); }
.eagle-settings .eagle-ph span,.eagle-settings .eagle-ph button{ padding:var(--spacing,4px) calc(var(--spacing,4px) * 3); border:1px solid var(--x-border-hover,rgba(128,128,128,.3)); border-radius:9999px; background:transparent; color:var(--x-fg-secondary,#536471); font-family:inherit; font-size:12px; line-height:16px; font-weight:400; cursor:pointer; }
.eagle-settings .eagle-ph span:hover,.eagle-settings .eagle-ph button:hover{ border-color:var(--x-fg-brand,#1D9BF0); background:rgba(29,155,240,.08); background:color-mix(in srgb,var(--x-fg-brand,#1D9BF0) 8%,transparent); color:var(--x-fg-brand,#1D9BF0); }
.eagle-settings .eagle-preview{ margin-top:calc(var(--spacing,4px) * 2.5); padding:calc(var(--spacing,4px) * 2.5) calc(var(--spacing,4px) * 3); border:0; border-radius:10px; background:var(--x-bg-tertiary,rgba(128,128,128,.08)); color:var(--x-fg-secondary,#536471); font:12px/18px Consolas,monospace; }
.eagle-settings .eagle-panel-foot{ gap:calc(var(--spacing,4px) * 3); padding:calc(var(--spacing,4px) * 3) calc(var(--spacing,4px) * 6) calc(var(--spacing,4px) * 4); border-top:1px solid var(--x-border-divider,rgba(128,128,128,.18)); }
.eagle-settings .eagle-panel-foot .hint{ font-size:13px; line-height:18px; color:var(--x-fg-secondary,#536471); }
.eagle-settings .eagle-btn{ display:inline-flex; align-items:center; justify-content:center; height:36px; padding:0 18px; border-radius:9999px; font-family:inherit; font-size:14px; line-height:1; font-weight:700; }
.eagle-settings .eagle-btn.primary{ background:var(--x-btn-brand,#1D9BF0); color:var(--x-fg-on-brand,#fff); border-color:transparent; }
.eagle-settings .eagle-btn.primary:hover{ background:var(--x-btn-brand-hover,var(--x-btn-brand,#1D9BF0)); }
.eagle-settings .eagle-btn.ghost{ background:transparent; color:var(--x-fg-primary,#0f1419); border-color:var(--x-border-hover,rgba(128,128,128,.35)); }
.eagle-settings .eagle-btn.ghost:hover{ background:var(--x-btn-ghost-hover,rgba(128,128,128,.08)); border-color:var(--x-border-active,rgba(128,128,128,.55)); color:var(--x-fg-primary,#0f1419); }
`;

  function injectCSS() {
    if (document.getElementById("eagle-save-style")) return;
    const s = document.createElement("style");
    s.id = "eagle-save-style";
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html !== undefined) e.innerHTML = html;
    return e;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* =========================== 7. Buttons =========================== */

  const ICON_SVG = `
<svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="M13 4h-.8c-.58 0-.95 0-1.23.02-.27.03-.37.06-.42.09a1 1 0 0 0-.44.44c-.03.05-.06.15-.09.42-.02.28-.02.65-.02 1.23V7h1.8q.81 0 1.4.03c.4.03.78.1 1.16.3a3 3 0 0 1 1.31 1.3c.2.39.27.78.3 1.17q.04.59.03 1.4v1.6l3 1.56V11h2v6.64l-5-2.58v7.58l-6.5-3.36L3 22.64V11.2q0-.81.03-1.4c.03-.4.1-.78.3-1.16a3 3 0 0 1 1.3-1.31c.39-.2.78-.27 1.17-.3q.6-.04 1.4-.03H8v-.8q0-.81.03-1.4c.03-.4.1-.78.3-1.16a3 3 0 0 1 1.3-1.31c.39-.2.78-.27 1.17-.3q.59-.04 1.4-.03h.8zM7.2 9c-.58 0-.95 0-1.23.02-.27.03-.37.06-.42.09a1 1 0 0 0-.44.44c-.03.05-.06.15-.09.42-.02.28-.02.65-.02 1.23v8.16l4.5-2.33 4.5 2.33V11.2c0-.58 0-.95-.02-1.23a1 1 0 0 0-.09-.42 1 1 0 0 0-.44-.44 1 1 0 0 0-.42-.09C12.75 9 12.38 9 11.8 9z"/>
  <path d="M20 4h3v2h-3v3h-2V6h-3V4h3V1h2z"/>
</svg>`;
  const GEAR_SVG = `
<svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="m13.46 1.75.3.45c.82 1.24 1.19 1.65 1.55 1.81.32.15.82.17 2.24-.15l.54-.13 2.17 2.17-.12.54c-.33 1.43-.3 1.92-.16 2.25.17.36.57.72 1.82 1.55l.45.3v2.92l-.45.3c-1.25.83-1.65 1.2-1.82 1.55-.14.33-.17.82.16 2.25l.12.54-2.17 2.17-.54-.13c-1.42-.32-1.92-.3-2.24-.15-.36.16-.73.57-1.56 1.81l-.3.45h-2.91l-.3-.45c-.83-1.24-1.2-1.65-1.56-1.81-.32-.15-.82-.17-2.24.15l-.54.13-2.17-2.17.12-.54c.33-1.43.3-1.92.16-2.25-.17-.36-.57-.72-1.82-1.55l-.44-.3v-2.92l.44-.3c1.25-.83 1.65-1.2 1.82-1.55.14-.33.17-.82-.16-2.25l-.12-.54L5.9 3.73l.54.13c1.42.32 1.92.3 2.24.15.36-.16.73-.57 1.56-1.81l.3-.45zm-1.86 2c-.63.93-1.25 1.7-2.09 2.08-.87.4-1.84.33-2.98.1l-.61.6c.23 1.14.3 2.11-.1 2.99-.38.84-1.14 1.45-2.07 2.09v.78c.93.64 1.7 1.25 2.08 2.1.4.87.32 1.84.09 2.97l.61.61c1.14-.23 2.1-.3 2.98.1.84.38 1.46 1.15 2.1 2.08h.78c.63-.93 1.25-1.7 2.09-2.08.88-.4 1.84-.33 2.98-.1l.61-.6c-.23-1.14-.3-2.11.1-2.99.38-.84 1.15-1.45 2.08-2.09v-.78c-.93-.64-1.7-1.25-2.09-2.1-.4-.87-.32-1.84-.09-2.97l-.61-.62c-1.14.24-2.1.31-2.98-.09-.84-.38-1.46-1.15-2.1-2.08zM14 12a2 2 0 1 0-4 0 2 2 0 0 0 4 0m2 0a4 4 0 1 1-8 0 4 4 0 0 1 8 0"/>
</svg>`;

  const BTN_TITLE = "保存到 Eagle";
  const WAITING_TITLE = "等待视频地址";

  let eagleTipEl = null;
  let eagleTipOwner = null;
  let eagleTipShowTimer = null;
  let eagleTipHideTimer = null;

  function ensureTipBubble() {
    if (!eagleTipEl || !eagleTipEl.isConnected) {
      eagleTipEl = el("div", "eagle-tip-bubble");
      eagleTipEl.setAttribute("role", "tooltip");
      document.body.appendChild(eagleTipEl);
    }
    return eagleTipEl;
  }

  function placeTipBubble(btn, bubble) {
    if (!btn || !btn.isConnected || !bubble) return false;
    const r = btn.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const spacing = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--spacing")) || 4;
    const br = bubble.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.left + r.width / 2 - br.width / 2), Math.max(8, innerWidth - br.width - 8));
    bubble.style.left = Math.round(left) + "px";
    bubble.style.top = Math.round(r.bottom + spacing) + "px";
    return true;
  }

  function showTipNow(btn, text) {
    if (!btn || !btn.isConnected || !text) return;
    const bubble = ensureTipBubble();
    clearTimeout(eagleTipHideTimer);
    bubble.textContent = text;
    bubble.classList.remove("show");
    if (!placeTipBubble(btn, bubble)) return;
    void bubble.offsetWidth;
    bubble.classList.add("show");
    eagleTipOwner = btn;
  }

  function scheduleButtonTip(btn, delay) {
    if (!btn) return;
    clearTimeout(eagleTipShowTimer);
    const text = btn.dataset.eagleTip || "";
    if (!text) return;
    if (delay > 0) {
      eagleTipShowTimer = setTimeout(() => {
        if (btn.matches(":hover") || document.activeElement === btn) showTipNow(btn, btn.dataset.eagleTip || "");
      }, delay);
    } else {
      showTipNow(btn, text);
    }
  }

  function hideButtonTip(btn) {
    if (btn && eagleTipOwner && eagleTipOwner !== btn) return;
    clearTimeout(eagleTipShowTimer);
    clearTimeout(eagleTipHideTimer);
    if (eagleTipEl) eagleTipEl.classList.remove("show");
    eagleTipOwner = null;
  }

  function setButtonTip(btn, text) {
    if (!btn) return;
    const changed = btn.dataset.eagleTip !== text;
    btn.dataset.eagleTip = text;
    btn.setAttribute("aria-label", text);
    btn.removeAttribute("title");
    if (changed && eagleTipOwner === btn) showTipNow(btn, text);
  }

  function flashButtonTip(btn, text, ms) {
    if (!btn) return;
    clearTimeout(btn._eagleTipTimer);
    setButtonTip(btn, text);
    showTipNow(btn, text);
    btn._eagleTipTimer = setTimeout(() => {
      btn._eagleTipTimer = null;
      hideButtonTip(btn);
    }, ms || 2500);
  }

  function bindButtonTip(btn) {
    if (!btn) return;
    btn.addEventListener("pointerenter", () => scheduleButtonTip(btn, 250));
    btn.addEventListener("pointerleave", () => hideButtonTip(btn));
    btn.addEventListener("focus", () => scheduleButtonTip(btn, 0));
    btn.addEventListener("blur", () => hideButtonTip(btn));
  }

  function makeBarButton(article) {
    const wrap = el("div", "eagle-bar-wrap");

    const btn = el("button", "eagle-bar-btn", ICON_SVG);
    btn.type = "button";
    setButtonTip(btn, BTN_TITLE);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      handleClick(btn, article);
    });
    btn.addEventListener("contextmenu", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      const now = !getCfg("askCategory");
      setCfg("askCategory", now);
      flashButtonTip(btn, now ? "保存前选择文件夹" : "直接保存", 2500);
      setTimeout(() => syncButton(btn, article), 2500);
    });
    wrap.appendChild(btn);

    const gear = el("button", "eagle-bar-btn eagle-gear", GEAR_SVG);
    gear.type = "button";
    setButtonTip(gear, "收藏设置");
    gear.addEventListener("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      openSettingsPanel(article);
    });
    bindButtonTip(btn);
    bindButtonTip(gear);
    wrap.appendChild(gear);

    return wrap;
  }

  function findActionBar(article) {
    if (!article) return null;
    try {
      // Prefer the stable data-engagement-action marker on new X-web.
      const marked = article.querySelector('[data-engagement-action="reply"]');
      if (marked && !isInQuotedTweet(marked, article)) {
        const g = marked.closest('div[role="group"]') || marked.parentElement;
        if (g && !isInQuotedTweet(g, article)) return g;
      }
      const groups = Array.from(article.querySelectorAll('div[role="group"]')).filter((g) => !isInQuotedTweet(g, article));
      for (const g of groups) {
        const btns = g.querySelectorAll("button");
        if (btns.length < 3) continue;
        let hit = 0;
        for (const b of btns) {
          const l = (b.getAttribute("aria-label") || "").toLowerCase();
          if (/reply|repost|retweet|like|bookmark|share|grok|转发|回复|喜欢|书签|分享|書籤|回覆|轉發|喜歡|답글|리포스트|마음에 들어요|북마크|공유|répondre|republier|aimer|partager|antworten|teilen|gefällt|liken|responder|me gusta|compartir|rispondi|mi piace|condividi|repondre/.test(l)) hit++;
        }
        if (hit >= 2) return g;
      }
      return groups.length ? groups[groups.length - 1] : null;
    } catch (e) { return null; }
  }

  function findShareControl(bar) {
    if (!bar) return null;
    try {
      const marked = bar.querySelector('[data-engagement-action="share"]');
      if (marked) {
        const el = marked.matches("button,a") ? marked : marked.querySelector("button,a");
        if (el) return el;
      }
      const legacy = bar.querySelector('[data-testid="share"]');
      if (legacy) {
        const el = legacy.matches("button,a") ? legacy : legacy.querySelector("button,a");
        if (el) return el;
      }
      for (const el of bar.querySelectorAll("button,a")) {
        if (el.closest(".eagle-bar-wrap")) continue;
        const l = (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "");
        if (/(^|[^a-z])share([^a-z]|$)|分享|共有|공유|partager|teilen|compartir|compartilhar|condividi/i.test(l)) return el;
      }
    } catch (e) {}
    return null;
  }

  // Walk up from the native Share control until its parent also owns another
  // action control. That parent is the real layout container (flex row / cluster).
  function findButtonInsertPoint(bar, shareRef) {
    try {
      let anchor = shareRef;
      let p = anchor.parentElement;
      while (p && p !== bar) {
        if (p.querySelector('[data-engagement-action="reply"], [data-engagement-action="retweet"], [data-engagement-action="like"]')) break;
        const controls = Array.from(p.querySelectorAll("button,a")).filter((el) => !el.closest(".eagle-bar-wrap"));
        if (controls.length !== 1) break;
        anchor = p;
        p = p.parentElement;
      }
      return { anchor, parent: anchor && anchor.parentElement };
    } catch (e) { return null; }
  }

  function findNativeIconPitch(shareRef, point) {
    try {
      if (!point || !point.parent) return 0;
      const sr = shareRef.getBoundingClientRect();
      const shareCenter = sr.left + sr.width / 2;
      const maxSide = Math.max(sr.width, sr.height) * 2.6;
      let sib = point.anchor ? point.anchor.previousElementSibling : null;
      while (sib) {
        if (!sib.matches(".eagle-bar-wrap")) {
          const ctrl = sib.matches("button,a") ? sib : (sib.querySelector("button,a") || sib);
          if (!(ctrl.textContent || "").trim()) {
            const r = ctrl.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.width <= maxSide && r.height <= maxSide) {
              const pitch = Math.abs(shareCenter - (r.left + r.width / 2));
              if (pitch > 0) return pitch;
            }
          }
        }
        sib = sib.previousElementSibling;
      }
    } catch (e) {}
    return 0;
  }

  function glyphClientRect(owner) {
    try {
      const svg = owner && (owner.matches && owner.matches("svg") ? owner : owner.querySelector("svg"));
      if (!svg) return null;
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      const parts = svg.querySelectorAll("path,circle,line,rect,polyline,polygon,ellipse,use");
      for (const part of parts) {
        const r = part.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) continue;
        left = Math.min(left, r.left); top = Math.min(top, r.top);
        right = Math.max(right, r.right); bottom = Math.max(bottom, r.bottom);
      }
      if (!isFinite(left)) return svg.getBoundingClientRect();
      return { left, top, right, bottom, width: right - left, height: bottom - top };
    } catch (e) { return null; }
  }

  function findNativeVisualGap(shareRef, point) {
    try {
      if (!point || !point.parent) return 0;
      const sr = glyphClientRect(shareRef, false);
      if (!sr || !(sr.width > 0)) return 0;
      let sib = point.anchor ? point.anchor.previousElementSibling : null;
      while (sib) {
        if (!sib.matches(".eagle-bar-wrap")) {
          const ctrl = sib.matches("button,a") ? sib : (sib.querySelector("button,a") || sib);
          const pr = glyphClientRect(ctrl, false);
          if (pr && pr.width > 0) {
            const gap = sr.left - pr.right;
            if (gap > -4 && gap < 48) return gap;
          }
        }
        sib = sib.previousElementSibling;
      }
    } catch (e) {}
    return 0;
  }

  // Read the layout and visual layers from the native Share control instead of
  // hard-coding one browser's pixel values. Our buttons take the same layout
  // footprint as the native anchor; the larger hover circle is painted by an
  // absolutely positioned ::before so it never affects layout.
  function readNativeButtonMetrics(shareRef, point) {
    const rr = shareRef.getBoundingClientRect();
    const ar = point && point.anchor ? point.anchor.getBoundingClientRect() : rr;
    const slotW = ar.width > 0 ? ar.width : rr.width;
    const slotH = ar.height > 0 ? ar.height : rr.height;
    let gap = 0;
    try {
      if (point && point.parent) {
        const cs = getComputedStyle(point.parent);
        const g = parseFloat(cs.columnGap);
        if (isFinite(g) && g >= 0) gap = g;
      }
    } catch (e) {}
    const svg = shareRef.querySelector("svg");
    const ir = svg ? svg.getBoundingClientRect() : null;
    const icon = ir && ir.width > 0 ? ir.width : Math.min(slotW, slotH) * 0.94;
    const nativePitch = findNativeIconPitch(shareRef, point);
    let pitch = slotW + gap;
    if (nativePitch >= Math.min(slotW, slotH) * 0.8 && nativePitch <= Math.max(slotW, slotH) * 2.6) pitch = nativePitch;
    const nativeGap = findNativeVisualGap(shareRef, point);
    let ring = Math.max(rr.width, rr.height, slotW, slotH);
    try {
      for (const node of shareRef.querySelectorAll("div,span")) {
        const nr = node.getBoundingClientRect();
        if (nr.width > 0 && nr.height > 0 && nr.width <= 96 && nr.height <= 96) {
          ring = Math.max(ring, nr.width, nr.height);
        }
      }
    } catch (e) {}
    // Legacy X action bars paint the hover circle as an absolutely positioned
    // child with an 8px overhang on every side. Keep that minimum even if the
    // child is not queryable yet when the button is first injected.
    if (!shareRef.hasAttribute("data-engagement-action")) {
      ring = Math.max(ring, slotW + 16);
    }
    // Layout boxes keep X's native slot footprint (so hit areas never overlap);
    // the larger hover circle is painted by ::before and does not affect layout.
    const innerGap = Math.max(0, pitch - slotW);
    const runWidth = 2 * slotW + innerGap;
    return {
      slotW: Math.round(slotW * 100) / 100,
      slotH: Math.round(slotH * 100) / 100,
      gap: Math.round(innerGap * 100) / 100,
      pitch: Math.round(pitch * 100) / 100,
      icon: Math.round(icon * 100) / 100,
      ring: Math.round(ring * 100) / 100,
      runWidth: Math.round(runWidth * 100) / 100,
      nativeGap: Math.round(nativeGap * 100) / 100,
    };
  }

  function applyButtonMetrics(wrap, m) {
    if (!wrap || !m) return;
    wrap.style.removeProperty("margin-left");
    wrap.style.removeProperty("width");
    wrap.style.removeProperty("--eagle-run-width");
    const second = wrap.querySelectorAll(".eagle-bar-btn")[1];
    if (second) second.style.removeProperty("margin-left");
    if (m.slotW > 0) wrap.style.setProperty("--eagle-slot-w", m.slotW + "px");
    if (m.slotH > 0) wrap.style.setProperty("--eagle-slot-h", m.slotH + "px");
    wrap.style.setProperty("--eagle-gap", m.gap + "px");
    if (m.icon > 0) wrap.style.setProperty("--eagle-icon", m.icon + "px");
    if (m.ring > 0) wrap.style.setProperty("--eagle-ring-size", m.ring + "px");
    if (m.runWidth > 0) wrap.style.setProperty("--eagle-run-width", m.runWidth + "px");
  }

  // Optical spacing: X's own icons have different transparent margins inside
  // their 24x24 viewBoxes, so equal DOM boxes do not mean equal visible gaps.
  // One read/calculate/write batch; a single rAF verification handles parent
  // flex redistribution without a synchronous layout-thrashing loop.
  function nudgeSpacing(wrap, shareRef, point, m) {
    try {
      const buttons = wrap.querySelectorAll(".eagle-bar-btn");
      const first = buttons[0], second = buttons[1];
      if (!first || !second) return;
      // Read phase: no DOM writes until every geometry value is captured.
      const sr = glyphClientRect(shareRef, false);
      const fr = glyphClientRect(first, false);
      const s2 = glyphClientRect(second, false);
      if (!sr || !fr || !s2 || !(sr.width > 0 && fr.width > 0 && s2.width > 0)) return;
      const ng = findNativeVisualGap(shareRef, point) || m.nativeGap;
      let err1, err2;
      if (ng > 0) {
        err1 = ng - (fr.left - sr.right);
        err2 = ng - (s2.left - fr.right);
      } else {
        const shareC = sr.left + sr.width / 2, eC = fr.left + fr.width / 2, sC = s2.left + s2.width / 2;
        err1 = m.pitch - (eC - shareC);
        err2 = m.pitch - (sC - eC);
      }
      const wr = wrap.getBoundingClientRect();
      const r1 = first.getBoundingClientRect();
      const r2 = second.getBoundingClientRect();
      const curWrapM = parseFloat(wrap.style.marginLeft) || 0;
      const curSecondM = parseFloat(getComputedStyle(second).marginLeft) || 0;
      const clampDelta = (d) => Math.max(-24, Math.min(24, d));
      const apply1 = Math.abs(err1) > 0.005 ? clampDelta(err1) : 0;
      const apply2 = Math.abs(err2) > 0.005 ? clampDelta(err2) : 0;
      // Write phase: one margin batch plus the matching wrapper width.
      if (apply1) wrap.style.marginLeft = (curWrapM + apply1) + "px";
      if (apply2) second.style.marginLeft = (curSecondM + apply2) + "px";
      const occupied = Math.max(r1.right, r2.right) - Math.min(wr.left, r1.left) + apply2;
      if (occupied > 0) {
        wrap.style.width = occupied + "px";
        wrap.style.setProperty("--eagle-run-width", occupied + "px");
      }
    } catch (e) {}
  }

  function alignButtonSpacing(wrap, shareRef, point, m) {
    if (!wrap || !shareRef) return;
    wrap.style.removeProperty("margin-left");
    const second = wrap.querySelectorAll(".eagle-bar-btn")[1];
    if (second) second.style.removeProperty("margin-left");
    wrap.style.removeProperty("width");
    wrap.style.removeProperty("--eagle-run-width");
    nudgeSpacing(wrap, shareRef, point, m);
    if (typeof requestAnimationFrame !== "function") return;
    const seq = (wrap._eagleVerifySeq || 0) + 1;
    wrap._eagleVerifySeq = seq;
    requestAnimationFrame(() => {
      if (!wrap.isConnected || wrap._eagleVerifySeq !== seq || document.hidden) return;
      nudgeSpacing(wrap, shareRef, point, m);
    });
  }

  function refreshOneWrap(wrap) {
    if (!wrap || !wrap.isConnected) return;
    const owner = wrap._eagleArticle;
    let shareRef = wrap._eagleShare;
    let anchor = wrap._eagleAnchor;
    if (!shareRef || !shareRef.isConnected || !anchor || !anchor.isConnected) {
      const bar = findActionBar(owner);
      shareRef = bar ? findShareControl(bar) : null;
      const point = shareRef ? findButtonInsertPoint(bar, shareRef) : null;
      anchor = point && point.anchor;
      if (!shareRef || !anchor) return;
      wrap._eagleShare = shareRef;
      wrap._eagleAnchor = anchor;
    }
    const parent = anchor.parentElement;
    if (!parent) return;
    const point = { anchor: anchor, parent: parent };
    const m = readNativeButtonMetrics(shareRef, point);
    if (!(m.slotW > 0 && m.slotH > 0 && m.ring > 0 && m.icon > 0)) return;
    applyButtonMetrics(wrap, m);
    alignButtonSpacing(wrap, shareRef, point, m);
  }

  function refreshOwnedMetrics() {
    let articles = [];
    try { articles = Array.from(document.querySelectorAll("article")); } catch (e) { return; }
    for (const art of articles) {
      const wrap = ownedWrap(art);
      if (wrap) refreshOneWrap(wrap);
    }
  }

  function ownedWrap(article) {
    try {
      for (const w of article.querySelectorAll(".eagle-bar-wrap")) {
        if (!isInQuotedTweet(w, article)) return w;
      }
    } catch (e) {}
    return null;
  }

  function libraryIndexing() {
    return !!(library.loading || library.loadingMore || (library.loaded && library.hasMore));
  }

  function syncButton(btn, article) {
    if (!btn || !article) return;
    if (btn.classList.contains("eagle-busy") || btn.classList.contains("eagle-pending")) return;
    btn.classList.remove("eagle-saved", "eagle-fail", "eagle-waiting", "eagle-checking");
    setButtonTip(btn, BTN_TITLE);
    const media = collectMedia(article);
    if (!media.hasMedia) return;
    if (media.pending > 0) {
      btn.classList.add("eagle-waiting");
      setButtonTip(btn, WAITING_TITLE);
      return;
    }
    if (isArticleSaved(article, media)) {
      btn.classList.add("eagle-saved");
      setButtonTip(btn, "已保存到 Eagle");
    } else if (libraryIndexing()) {
      btn.classList.add("eagle-checking");
      setButtonTip(btn, "正在核对 Eagle 收藏…");
    }
  }

  function syncAllButtons() {
    let articles = [];
    try { articles = Array.from(document.querySelectorAll("article")); } catch (e) { return; }
    for (const art of articles) {
      if (isNestedPostRoot(postRoot(art)) && !quoteAllowed()) {
        const stale = ownedWrap(art);
        if (stale) stale.remove();
        continue;
      }
      const wrap = ownedWrap(art);
      if (!wrap) continue;
      syncButton(wrap.querySelector(".eagle-bar-btn"), art);
    }
  }

  function injectOneArticle(art) {
    if (!art || !art.isConnected || ownedWrap(art)) return;
    // Show the button as soon as the tweet HAS media (even if the video's mp4
    // address has not arrived yet); it renders as a waiting state and turns
    // usable automatically once harvest() finds the address.
    let media = null;
    try { media = collectMedia(art); } catch (e) {}
    if (!media || !media.hasMedia) return;
    const bar = findActionBar(art);
    if (!bar) return;
    const wrap = makeBarButton(art);
    wrap._eagleArticle = art;
    const shareRef = findShareControl(bar);
    const point = shareRef ? findButtonInsertPoint(bar, shareRef) : null;
    if (shareRef && point && point.parent) {
      const m = readNativeButtonMetrics(shareRef, point);
      if (!(m.slotW > 0 && m.slotH > 0 && m.ring > 0 && m.icon > 0)) return;
      applyButtonMetrics(wrap, m);
      try { point.parent.insertBefore(wrap, point.anchor.nextSibling); } catch (e) { return; }
      wrap._eagleShare = shareRef;
      wrap._eagleAnchor = point.anchor;
      observeBarParent(point.parent);
      alignButtonSpacing(wrap, shareRef, point, m);
    } else {
      try { bar.appendChild(wrap); } catch (e) { return; }
    }
    syncButton(wrap.querySelector(".eagle-bar-btn"), art);
  }

  function injectAll() {
    injectCSS();
    for (const art of collectPostArticles()) injectOneArticle(art);
  }

  /* =========================== 8. Click flow =========================== */

  async function handleClick(btn, article) {
    if (btn.classList.contains("eagle-busy")) return;
    if (btn.classList.contains("eagle-pending")) {
      flashButtonTip(btn, "等待下载完成", 1500);
      return;
    }
    if (btn.classList.contains("eagle-saved")) {
      flashButtonTip(btn, "已保存到 Eagle", 1500);
      return;
    }
    const media = collectMedia(article);
    const targets = media.targets;
    if (media.pending > 0) {
      btn.classList.add("eagle-waiting");
      flashButtonTip(btn, WAITING_TITLE, 2000);
      return;
    }
    if (!targets.length) {
      btn.classList.add("eagle-fail");
      flashButtonTip(btn, "没有可保存的媒体", 2500);
      setTimeout(() => { btn.classList.remove("eagle-fail"); syncButton(btn, article); }, 2500);
      return;
    }
    if (library.hasMore && !isArticleSaved(article, media)) {
      btn.classList.add("eagle-busy");
      flashButtonTip(btn, "核对历史收藏…", 1500);
      let known = false;
      try { known = await hydrateForSaved(article, media); } finally { btn.classList.remove("eagle-busy"); }
      if (known) {
        syncButton(btn, article);
        flashButtonTip(btn, "已保存到 Eagle", 1800);
        return;
      }
    }
    if (getCfg("askCategory")) {
      openCategoryPanel(targets, article, async (extra) => { await doSaveAll(btn, targets, article, extra); });
    } else {
      await doSaveAll(btn, targets, article, null);
    }
  }

  async function doSaveAll(btn, targets, article, extra) {
    btn.classList.add("eagle-busy");
    btn.classList.remove("eagle-checking", "eagle-waiting");
    flashButtonTip(btn, "正在保存…", 1500);
    const total = targets.length;
    const results = [];   // { index, url, name, item, error }
    if (!library.loaded) { try { await loadLibraryIndex(); } catch (e) {} }
    const saveStatus = getStatusInfo(article);
    const existingStatusKeys = new Set();
    const claimedStatusKeys = new Set();
    if (saveStatus && saveStatus.id && library.status.has(saveStatus.id)) {
      for (const k of library.status.get(saveStatus.id).keys()) existingStatusKeys.add(k);
    }

    /* Phase 1: submit each item separately.
       Submission and confirmation stay separate:
         awaiting confirmation inside the loop would block later items up to 45s per item.
           This made saves look partial and let one slow item delay the rest.
         Submit everything first, then confirm together so one click submits all. */
    for (let i = 0; i < total; i++) {
      const t = targets[i];
      const rawBase = (extra && extra.name && total === 1) ? extra.name : buildName(article, t.url);
      const safeBase = sanitizeNamePart(rawBase).trim() || "twitter media";
      const suffixLen = applySeq("", i, total).length;
      const name = applySeq(safeBase.slice(0, Math.max(1, MAX_NAME_LEN - suffixLen)).trim(), i, total);
      try {
        const r = await submitOne(t.url, name, extra, article);
        if (r && r.started) {
          results.push({ index: i, url: t.url, name, item: null, error: null });
        } else {
          results.push({ index: i, url: t.url, name, item: null, error: (r && r.error) || "提交失败" });
        }
      } catch (e) {
        results.push({ index: i, url: t.url, name, item: null, error: e.message });
      }
      if (i < total - 1) await sleep(SUBMIT_GAP_MS);
    }

    const failedSubmit = results.filter((r) => r.error);
    log("提交阶段完成：成功 " + (total - failedSubmit.length) + " / " + total);
    let likeOutcome = "";
    if (getCfg("likeOnSave") && results.some((r) => !r.error)) likeOutcome = likeCurrentPost(article);

    /* Phase 2: confirm concurrently with one shared deadline (Eagle returns 200 async).
       Eagle's own notification reports completion; the script draws no duplicate toast. */
    await confirmAll(results, saveStatus, existingStatusKeys, claimedStatusKeys);

    btn.classList.remove("eagle-busy");
    setButtonTip(btn, BTN_TITLE);
    const okItems = results.filter((r) => r.item).map((r) => r.item);
    const pendingList = results.filter((r) => r.pending);
    const badList = results.filter((r) => !r.item && !r.pending);
    const likeNote = (getCfg("likeOnSave") && likeOutcome)
      ? ((likeOutcome === "clicked" || likeOutcome === "already") ? "已喜欢" : "点赞未确认")
      : "";

    if (badList.length) {
      // Only an explicit submit failure counts as a real failure.
      btn.classList.add("eagle-fail");
      const reason = badList[0] && (badList[0].error || "未知原因");
      const shortReason = String(reason).replace(/\s+/g, " ").trim().slice(0, 36);
      flashButtonTip(btn, "保存失败：" + shortReason + (badList.length > 1 ? "（" + badList.length + " 项）" : ""), 5000);
      log("保存失败：" + String(reason).slice(0, 160) + "（" + badList.length + " 项）");
      setTimeout(() => { btn.classList.remove("eagle-fail"); syncButton(btn, article); }, 5000);
    } else if (pendingList.length) {
      // Accepted by Eagle but not confirmed in the library yet: wait for its notification.
      btn.classList.add("eagle-pending");
      flashButtonTip(btn, "等待下载完成" + (likeNote ? " · " + likeNote : ""), 2500);
      setTimeout(() => { btn.classList.remove("eagle-pending"); syncButton(btn, article); }, 4000);
    } else {
      btn.classList.add("eagle-saved");
      if (likeNote) flashButtonTip(btn, "已保存 · " + likeNote, 3000);
      else setButtonTip(btn, "已保存到 Eagle");
      if (getCfg("autoOpen") && okItems[0] && okItems[0].id) {
        setTimeout(() => openEagleItem(okItems[0].id), 700);
      }
    }
  }

  // Submit one task to Eagle without waiting for download completion.
  async function submitOne(url, name, extra, article) {
    try {
      const r = await saveToEagle(url, name, extra, article);
      if (!r || (r.status !== "success" && r.status !== undefined)) {
        return { started: false, error: "Eagle 返回：" + JSON.stringify(r).slice(0, 120) };
      }
      return { started: true };
    } catch (e) {
      return { started: false, error: e.message };
    }
  }

  // Submission succeeded (HTTP 200) but polling did not confirm it in time.
  // This is pending, not failed; large files or a busy Eagle commonly need more time.
  const PENDING_MARK = Symbol("eagle-pending");

  // Poll until submitted media are confirmed in the Eagle library.
  async function confirmAll(results, statusInfo, existingStatusKeys, claimedStatusKeys) {
    const entries = results.filter((r) => !r.error).map((r) => ({
      r: r, key: mediaKey(r.url), done: false,
    }));
    if (!entries.length) return;
    function claim(entry, it) {
      if (!it) return;
      entry.done = true;
      entry.r.item = it;
      indexItem(it);
      if (entry.key) savedIds.add(entry.key);
      if (statusInfo && statusInfo.id && claimedStatusKeys && statusIdOfUrl(it.url) === statusInfo.id) {
        claimedStatusKeys.add(itemKeyOf(it, normalizeNameKey(it.name)));
      }
    }
    async function tryFind(entry) {
      if (entry.done) return true;
      const found = await findByKeyOrName(entry.key, entry.r.name);
      if (found) { claim(entry, found); return true; }
      if (statusInfo && statusInfo.id) {
        // Name matching can miss when Eagle sanitizes characters (e.g. "%") out
        // of the filename. Since every save now carries the tweet permalink,
        // a newly arrived item under that status id proves completion too.
        const m = library.status.get(statusInfo.id);
        if (m) {
          for (const [k, it] of m) {
            if ((existingStatusKeys && existingStatusKeys.has(k)) || (claimedStatusKeys && claimedStatusKeys.has(k))) continue;
            if (entries.some((e) => e.r.item === it)) continue;
            claim(entry, it);
            return true;
          }
        }
      }
      return false;
    }
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    while (true) {
      await Promise.all(entries.filter((e) => !e.done).map((e) => tryFind(e)));
      if (entries.every((e) => e.done) || Date.now() >= deadline) break;
      await sleep(CONFIRM_INTERVAL_MS);
      await refreshLibrary(100);
    }
    for (const entry of entries) {
      if (!entry.done) entry.r.pending = PENDING_MARK;
    }
  }

  function openEagleItem(id) {
    if (!id) return;
    const href = "eagle://item/" + id;
    try {
      const a = document.createElement("a");
      a.href = href;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 0);
    } catch (e) {
      try { window.open(href, "_self"); } catch (e2) { log("打开 Eagle 失败", e2.message); }
    }
  }

  /* =========================== 9. Settings panel =========================== */

  const PLACEHOLDERS = [
    ["{user-name}", "显示名"],
    ["{user-id}", "用户 ID"],
    ["{status-id}", "帖子 ID"],
    ["{date-time}", "时间"],
    ["{full-text}", "帖子正文"],
    ["{file-name}", "文件名"],
    ["{file-type}", "扩展名"],
  ];

  const HEAD_ICON = ICON_SVG;

  function segIcon(kind) {
    const box = (inner, stroke) =>
      `<svg class="ico" viewBox="0 0 40 30" xmlns="http://www.w3.org/2000/svg">
        <rect x="1" y="1" width="38" height="28" rx="5" fill="#fff" stroke="${stroke || "#dcdcdc"}"/>
        ${inner}</svg>`;
    if (kind === "video") return box(`<rect x="7" y="7" width="15" height="16" rx="2.5" fill="#eef3f9" stroke="#bcc9d9"/><path d="M24 15l9 5.5-9 5.5z" fill="#1D9BF0"/>`);
    if (kind === "image") return box(`<circle cx="12" cy="11" r="2.6" fill="#1D9BF0"/><path d="M5 24l8-9 6 6 4-3 12 6z" fill="#cfe0f5"/>`);
    if (kind === "all") return box(`<path d="M5 24l7-8 5 5 4-3 14 6z" fill="#cfe0f5"/><circle cx="11" cy="11" r="2.4" fill="#1D9BF0"/><rect x="25" y="6" width="10" height="9" rx="2" fill="#1D9BF0"/>`);
    return box(`<circle cx="20" cy="15" r="8.5" fill="none" stroke="#c2c2c2" stroke-width="2"/><path d="M14 9l12 12" stroke="#c2c2c2" stroke-width="2"/>`);
  }

  function rowSwitch(title, desc, checked, onChange) {
    const row = el("div", "eagle-row");
    const txt = el("div", "txt");
    txt.appendChild(el("div", "ttl", escapeHtml(title)));
    if (desc) txt.appendChild(el("div", "desc", escapeHtml(desc)));
    row.appendChild(txt);
    const sw = el("label", "eagle-switch");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = !!checked;
    input.setAttribute("aria-label", title);
    input.addEventListener("change", () => onChange(input.checked));
    sw.appendChild(input);
    sw.appendChild(el("span", "slider"));
    row.appendChild(sw);
    return row;
  }

  function closeEaglePanels() {
    for (const id of ["eagle-panel-mask", "eagle-cat-mask"]) {
      const old = document.getElementById(id);
      if (!old) continue;
      if (typeof old._eagleClose === "function") old._eagleClose();
      else old.remove();
    }
  }

  function initDialog(mask, panel, initialFocus) {
    mask.setAttribute("role", "dialog");
    mask.setAttribute("aria-modal", "true");
    mask._prevFocus = document.activeElement;
    panel.tabIndex = -1;
    setTimeout(() => {
      try {
        const target = initialFocus || mask.querySelector("button, input, textarea, select, [tabindex]") || panel;
        if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
      } catch (e) {}
    }, 0);
  }

  function dialogKeyHandler(mask, close) {
    return function (e) {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
        return;
      }
      if (e.key !== "Tab") return;
      const focusables = Array.from(mask.querySelectorAll('button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])'))
        .filter((node) => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      if (!focusables.length) return;
      const first = focusables[0], last = focusables[focusables.length - 1];
      if (e.shiftKey && (document.activeElement === first || !mask.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !mask.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    };
  }

  function openSettingsPanel(article) {
    closeEaglePanels();

    const mask = el("div", "eagle-panel-mask eagle-settings-mask");
    mask.id = "eagle-panel-mask";
    const panel = el("div", "eagle-panel eagle-settings");
    try {
      const rootStyle = getComputedStyle(document.documentElement);
      const hasXTokens = rootStyle.getPropertyValue("--x-bg-primary").trim() || rootStyle.getPropertyValue("--x-modal-bg").trim();
      if (!hasXTokens && window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches) panel.classList.add("eagle-settings-dark");
    } catch (e) {}

    const head = el("div", "eagle-panel-head");
    head.innerHTML = HEAD_ICON + '<span id="eagle-settings-title">收藏设置</span>';
    panel.appendChild(head);

    const body = el("div", "eagle-panel-body");

    /* Card 1: which media to collect (segmented control). */
    const card1 = el("div", "eagle-card");
    card1.appendChild(el("div", "eagle-card-title", "收藏媒体"));
    const seg = el("div", "eagle-seg");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", "收藏媒体");
    const SEGS = [
      { key: "all", label: "全部", v: true, i: true },
      { key: "video", label: "仅视频", v: true, i: false },
      { key: "image", label: "仅图片", v: false, i: true },
      { key: "none", label: "关闭", v: false, i: false },
    ];
    function currentSegKey() {
      const v = !!getCfg("catchVideo"), i = !!getCfg("catchImage");
      const s = SEGS.find((x) => x.v === v && x.i === i);
      return s ? s.key : "all";
    }
    const segEls = [];
    for (const s of SEGS) {
      const item = el("div", "eagle-seg-item" + (currentSegKey() === s.key ? " on" : ""));
      item.setAttribute("role", "radio");
      item.setAttribute("aria-checked", currentSegKey() === s.key ? "true" : "false");
      item.setAttribute("aria-label", s.label);
      item.tabIndex = 0;
      item.innerHTML = segIcon(s.key) + '<span class="lbl">' + s.label + "</span>";
      const selectSeg = () => {
        setCfg("catchVideo", s.v);
        setCfg("catchImage", s.i);
        segEls.forEach((x) => {
          const on = x.s.key === s.key;
          x.el.classList.toggle("on", on);
          x.el.setAttribute("aria-checked", on ? "true" : "false");
        });
        hint.textContent = "已保存";
        scheduleSync();
        updatePreview();
      };
      item.addEventListener("click", selectSeg);
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectSeg(); }
      });
      segEls.push({ el: item, s: s });
      seg.appendChild(item);
    }
    card1.appendChild(seg);
    body.appendChild(card1);

    /* Card 2: filename template. */
    const card2 = el("div", "eagle-card");
    card2.appendChild(el("div", "eagle-card-title", "文件名格式"));
    const tpl = el("textarea", "eagle-tpl");
    tpl.spellcheck = false;
    tpl.value = getCfg("nameTemplate") || DEFAULT_TEMPLATE;
    card2.appendChild(tpl);

    const phBox = el("div", "eagle-ph");
    for (const [ph, label] of PLACEHOLDERS) {
      const chip = el("button", null, escapeHtml(label));
      chip.type = "button";
      chip.title = "插入：" + label + "（" + ph + "）";
      chip.setAttribute("aria-label", chip.title);
      chip.addEventListener("click", () => {
        const s = tpl.selectionStart == null ? tpl.value.length : tpl.selectionStart;
        const e2 = tpl.selectionEnd == null ? tpl.value.length : tpl.selectionEnd;
        tpl.value = tpl.value.slice(0, s) + ph + tpl.value.slice(e2);
        tpl.focus();
        tpl.selectionStart = tpl.selectionEnd = s + ph.length;
        updatePreview();
      });
      phBox.appendChild(chip);
    }
    card2.appendChild(phBox);
    const preview = el("div", "eagle-preview");
    card2.appendChild(preview);
    body.appendChild(card2);

    /* Card 3: behavior. */
    const card3 = el("div", "eagle-card");
    card3.appendChild(rowSwitch("保存前选择文件夹", "点击后先选文件夹、标签和备注。", getCfg("askCategory"), (v) => setCfg("askCategory", v)));
    card3.appendChild(rowSwitch("引用帖可单独保存", "开启后，引用帖有自己的操作栏时可单独显示保存按钮；主帖不会携带引用媒体。", getCfg("catchQuoteImage"), (v) => {
      setCfg("catchQuoteImage", v);
      for (const a of collectPostArticles()) queueArticle(a);
      scheduleSync();
      updatePreview();
    }));
    card3.appendChild(rowSwitch("记住上次选择", "自动带上上次的文件夹和标签。", getCfg("rememberFolder"), (v) => setCfg("rememberFolder", v)));
    card3.appendChild(rowSwitch("保存后打开 Eagle", "完成后跳转到 Eagle 中对应条目。", getCfg("autoOpen"), (v) => setCfg("autoOpen", v)));
    card3.appendChild(rowSwitch("保存时同时点赞", "保存被接受后，同时喜欢当前帖子。", getCfg("likeOnSave"), (v) => setCfg("likeOnSave", v)));
    body.appendChild(card3);

    panel.appendChild(body);

    const foot = el("div", "eagle-panel-foot");
    const hint = el("div", "hint", "更改会自动保存");
    foot.appendChild(hint);
    const right = el("div", null, "");
    right.style.display = "flex";
    right.style.gap = "10px";
    const resetBtn = el("button", "eagle-btn ghost", "恢复默认");
    resetBtn.type = "button";
    const okBtn = el("button", "eagle-btn primary", "完成");
    okBtn.type = "button";
    right.appendChild(resetBtn);
    right.appendChild(okBtn);
    foot.appendChild(right);
    panel.appendChild(foot);

    mask.appendChild(panel);
    document.body.appendChild(mask);
    mask.setAttribute("aria-labelledby", "eagle-settings-title");
    initDialog(mask, panel, panel.querySelector(".eagle-btn.primary") || null);

    const switchInputs = panel.querySelectorAll(".eagle-switch input");

    function updatePreview() {
      const tg = collectTargets(article);
      const sample = tg.length ? tg[0].url : "";
      try {
        const ext = sample && /pbs\.twimg\.com/.test(sample) ? "jpg" : sample ? "mp4" : "jpg";
        preview.textContent = renderTemplate(tpl.value, metaForArticle(article, sample)) + "." + ext;
      } catch (e) {
        preview.textContent = "(预览失败: " + e.message + ")";
      }
    }
    tpl.addEventListener("input", () => {
      setCfg("nameTemplate", tpl.value.trim() || DEFAULT_TEMPLATE);
      hint.textContent = "已保存";
      updatePreview();
    });
    updatePreview();

    resetBtn.addEventListener("click", () => {
      for (const k of Object.keys(DEFAULTS)) {
        if (k !== "lastFolderId" && k !== "lastTags") setCfg(k, DEFAULTS[k]);
      }
      tpl.value = DEFAULT_TEMPLATE;
      const vals = [getCfg("askCategory"), getCfg("catchQuoteImage"), getCfg("rememberFolder"), getCfg("autoOpen"), getCfg("likeOnSave")];
      const arr = Array.prototype.slice.call(switchInputs);
      arr.forEach((inp, i) => { if (vals[i] !== undefined) inp.checked = !!vals[i]; });
      const cur = currentSegKey();
      segEls.forEach((x) => {
        const on = x.s.key === cur;
        x.el.classList.toggle("on", on);
        x.el.setAttribute("aria-checked", on ? "true" : "false");
      });
      hint.textContent = "已恢复默认";
      updatePreview();
      scheduleSync();
    });

    function close() {
      setCfg("nameTemplate", tpl.value.trim() || DEFAULT_TEMPLATE);
      mask.remove();
      document.removeEventListener("keydown", onKey, true);
      try { if (mask._prevFocus && mask._prevFocus.isConnected) mask._prevFocus.focus({ preventScroll: true }); } catch (e) {}
      scheduleSync();
    }
    mask._eagleClose = close;
    const onKey = dialogKeyHandler(mask, close);
    document.addEventListener("keydown", onKey, true);
    mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
    okBtn.addEventListener("click", close);
  }

  /* =========================== 10. Category panel =========================== */

  let foldersCache = null;
  let tagsCache = null;

  async function getFolders() {
    if (foldersCache) return foldersCache;
    try {
      foldersCache = ((await apiGet("/api/folder/list")) || {}).data || [];
      return foldersCache;
    } catch (e) { return []; }
  }
  async function getTags() {
    if (tagsCache) return tagsCache;
    try {
      tagsCache = ((await apiGet("/api/tag/list")) || {}).data || [];
      return tagsCache;
    } catch (e) { return []; }
  }
  function flattenFolders(list, depth) {
    const out = [];
    for (const f of list || []) {
      if (!f) continue;
      out.push({ id: f.id, name: (depth ? "　".repeat(depth) + "└ " : "") + (f.name || "未命名") });
      if (f.children && f.children.length) out.push(...flattenFolders(f.children, depth + 1));
    }
    return out;
  }

  function openCategoryPanel(targets, article, onConfirm) {
    closeEaglePanels();

    const mask = el("div", "eagle-panel-mask");
    mask.id = "eagle-cat-mask";
    const panel = el("div", "eagle-panel");
    const head = el("div", "eagle-panel-head");
    head.innerHTML = HEAD_ICON + '<span id="eagle-cat-title">保存到 Eagle（' + targets.length + " 项）</span>";
    panel.appendChild(head);

    const body = el("div", "eagle-panel-body");
    const card = el("div", "eagle-card");

    const mkField = (labelText, node) => {
      const f = el("div", null, "");
      f.style.marginBottom = "12px";
      const lb = el("div", "eagle-card-title", escapeHtml(labelText));
      lb.style.marginBottom = "6px";
      f.appendChild(lb);
      f.appendChild(node);
      return f;
    };

    const nameInput = el("input", "eagle-tpl");
    nameInput.type = "text";
    nameInput.style.fontFamily = "inherit";
    nameInput.style.minHeight = "0";
    nameInput.value = targets.length === 1 ? buildName(article, targets[0].url) : "";
    if (targets.length > 1) nameInput.placeholder = "多项时按文件名格式生成";
    card.appendChild(mkField("文件名", nameInput));

    const folderSel = document.createElement("select");
    folderSel.className = "eagle-tpl";
    folderSel.style.fontFamily = "inherit";
    folderSel.style.minHeight = "0";
    const opt0 = document.createElement("option");
    opt0.value = "";
    opt0.textContent = "不指定（存到「全部」）";
    folderSel.appendChild(opt0);
    card.appendChild(mkField("文件夹", folderSel));

    const tagInput = el("input", "eagle-tpl");
    tagInput.type = "text";
    tagInput.style.fontFamily = "inherit";
    tagInput.style.minHeight = "0";
    tagInput.placeholder = "输入标签后回车";
    card.appendChild(mkField("标签", tagInput));

    const remember = !!getCfg("rememberFolder");
    const tagSet = new Set(remember ? String(getCfg("lastTags") || "").split(",").map((s) => s.trim()).filter(Boolean) : []);
    let suggestedTags = [];
    const chipBox = el("div", "eagle-ph");
    card.appendChild(chipBox);
    function renderChips() {
      chipBox.innerHTML = "";
      for (const t of tagSet) {
        const c = el("button", null, escapeHtml(t) + " ✕");
        c.type = "button";
        c.title = "点击移除";
        c.addEventListener("click", () => { tagSet.delete(t); renderChips(); });
        chipBox.appendChild(c);
      }
      for (const n of suggestedTags) {
        if (tagSet.has(n)) continue;
        const c = el("button", null, "+ " + escapeHtml(n));
        c.type = "button";
        c.addEventListener("click", () => { tagSet.add(n); renderChips(); });
        chipBox.appendChild(c);
      }
    }
    renderChips();
    tagInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        const v = tagInput.value.trim().replace(/,$/, "");
        if (v) { tagSet.add(v); tagInput.value = ""; renderChips(); }
      }
    });

    const anno = document.createElement("textarea");
    anno.className = "eagle-tpl";
    anno.style.fontFamily = "inherit";
    anno.style.minHeight = "50px";
    anno.placeholder = "添加备注（可选）";
    card.appendChild(mkField("备注", anno));

    body.appendChild(card);
    panel.appendChild(body);

    const foot = el("div", "eagle-panel-foot");
    const hint = el("div", "hint", "加载中…");
    foot.appendChild(hint);
    const right = el("div", null, "");
    right.style.display = "flex";
    right.style.gap = "10px";
    const cancel = el("button", "eagle-btn ghost", "取消");
    cancel.type = "button";
    const ok = el("button", "eagle-btn primary", "保存");
    ok.type = "button";
    right.appendChild(cancel);
    right.appendChild(ok);
    foot.appendChild(right);
    panel.appendChild(foot);

    mask.appendChild(panel);
    document.body.appendChild(mask);
    mask.setAttribute("aria-labelledby", "eagle-cat-title");
    initDialog(mask, panel, nameInput);

    getFolders().then((raw) => {
      const flat = flattenFolders(raw, 0);
      for (const f of flat) {
        const o = document.createElement("option");
        o.value = f.id;
        o.textContent = f.name;
        folderSel.appendChild(o);
      }
      const last = String(getCfg("lastFolderId") || "");
      if (remember && last && flat.some((f) => f.id === last)) folderSel.value = last;
      hint.textContent = flat.length ? flat.length + " 个文件夹" : "未读取到文件夹";
      getTags().then((tags) => {
        const names = (tags || []).map((t) => (t && t.name) || "").filter(Boolean).slice(0, 12);
        suggestedTags = names;
        renderChips();
      });
    });

    function close() {
      mask.remove();
      document.removeEventListener("keydown", onKey, true);
      try { if (mask._prevFocus && mask._prevFocus.isConnected) mask._prevFocus.focus({ preventScroll: true }); } catch (e) {}
    }
    mask._eagleClose = close;
    const onKey = dialogKeyHandler(mask, close);
    document.addEventListener("keydown", onKey, true);
    mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
    cancel.addEventListener("click", close);

    ok.addEventListener("click", async () => {
      const extra = {
        folderId: folderSel.value,
        tags: Array.from(tagSet),
        annotation: anno.value.trim(),
        name: nameInput.value.trim(),
      };
      if (getCfg("rememberFolder")) {
        setCfg("lastFolderId", extra.folderId);
        setCfg("lastTags", extra.tags.join(","));
      }
      close();
      await onConfirm(extra);
    });
  }

  /* =========================== 11. Boot =========================== */

  let syncTimer = null;
  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      processPendingArticles();
      syncAllButtons();
    }, 350);
  }

  let tickBusy = false;
  async function tickLibraryAndButtons() {
    if (tickBusy) return;
    tickBusy = true;
    try {
      await refreshLibrary(100);
    } catch (e) {}
    tickBusy = false;
    syncAllButtons();
  }

  let scanTimer = null;
  let scanObserver = null;
  let scanFirstDue = 0;
  let scanFallbackTimer = null;
  let tickTimer = null;
  let barResizeObserver = null;
  const observedBarParents = new Set();
  let scanCount = 0;
  let incrementalScans = 0;
  let lastScanMs = 0;
  const pendingArticles = new Set();
  const MAX_PENDING_ARTICLES = 400;

  function queueArticle(art) {
    if (!art || pendingArticles.has(art)) return;
    if (pendingArticles.size < MAX_PENDING_ARTICLES) pendingArticles.add(art);
  }

  function queueArticleNode(node) {
    if (!node || node.nodeType !== 1) return false;
    let queued = false;
    const candidates = [];
    try {
      if (node.matches('article,[role="article"]')) candidates.push(node);
      const anc = node.closest && node.closest('article,[role="article"]');
      if (anc) candidates.push(anc);
      for (const el of node.querySelectorAll('article,[role="article"]')) candidates.push(el);
      for (const el of candidates) {
        const root = postRoot(el);
        if (!root) continue;
        const art = root.tagName === "ARTICLE" ? root : (root.querySelector("article") || root);
        if (art && !pendingArticles.has(art) && pendingArticles.size < MAX_PENDING_ARTICLES) {
          pendingArticles.add(art);
          queued = true;
        }
      }
    } catch (e) {}
    return queued;
  }

  function processPendingArticles() {
    if (document.hidden) return;
    const batch = [];
    for (const art of pendingArticles) {
      pendingArticles.delete(art);
      batch.push(art);
      if (batch.length >= 50) break;
    }
    for (const art of batch) {
      if (!art || !art.isConnected) continue;
      const wrap = ownedWrap(art);
      if (wrap) syncButton(wrap.querySelector(".eagle-bar-btn"), art);
      else injectOneArticle(art);
    }
    incrementalScans++;
    pruneBarObservers();
    if (pendingArticles.size) scheduleMediaScan(0);
  }

  function runMediaScan() {
    if (document.hidden) return;
    const started = performance.now();
    scanPerformance();
    scanScripts();
    scanDomImages();
    injectAll();
    pendingArticles.clear();
    pruneBarObservers();
    scanCount++;
    lastScanMs = Math.round((performance.now() - started) * 100) / 100;
  }

  function scheduleMediaScan(delay) {
    if (document.hidden) return;
    const ms = delay == null ? 220 : delay;
    const now = Date.now();
    if (!scanFirstDue || scanFirstDue <= now) scanFirstDue = now + 1000;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanFirstDue = 0;
      if (!document.hidden) processPendingArticles();
    }, Math.max(0, Math.min(ms, scanFirstDue - now)));
  }

  function startRuntimeLoops() {
    if (document.hidden) return;
    if (!scanObserver) {
      try {
        // Trailing debounce with a 1s max wait: bursts are coalesced instead of
        // running one full scan per fixed interval.
        scanObserver = new MutationObserver((records) => {
          let queued = false;
          let removed = false;
          for (const rec of records) {
            if (rec.type === "attributes") { if (queueArticleNode(rec.target)) queued = true; continue; }
            for (const node of rec.addedNodes) if (queueArticleNode(node)) queued = true;
            if (rec.removedNodes.length) removed = true;
          }
          if (removed) pruneBarObservers();
          if (queued) scheduleMediaScan(220);
        });
        scanObserver.observe(document.documentElement, {
          childList: true, subtree: true, attributes: true, attributeFilter: ["src"],
        });
      } catch (e) { scanObserver = null; }
    }
    if (!barResizeObserver && typeof ResizeObserver === "function") {
      try {
        barResizeObserver = new ResizeObserver((entries) => {
          if (document.hidden) return;
          for (const entry of entries) {
            try {
              for (const wrap of entry.target.querySelectorAll(".eagle-bar-wrap")) refreshOneWrap(wrap);
            } catch (e) {}
          }
        });
        observedBarParents.clear();
        for (const wrap of document.querySelectorAll(".eagle-bar-wrap")) observeBarParent(wrap.parentElement);
      } catch (e) { barResizeObserver = null; }
    }
    if (scanFallbackTimer == null) scanFallbackTimer = setInterval(runMediaScan, 12000);
    scheduleLibraryHydration(80);
    if (tickTimer == null) tickTimer = setInterval(() => {
      if (!document.hidden && document.querySelector(".eagle-bar-wrap")) tickLibraryAndButtons().catch(() => {});
    }, 4000);
  }

  function stopRuntimeLoops() {
    clearTimeout(scanTimer);
    scanTimer = null;
    scanFirstDue = 0;
    if (scanFallbackTimer != null) { clearInterval(scanFallbackTimer); scanFallbackTimer = null; }
    if (tickTimer != null) { clearInterval(tickTimer); tickTimer = null; }
    if (library.hydrateTimer != null) {
      try { if (typeof cancelIdleCallback === "function") cancelIdleCallback(library.hydrateTimer); } catch (e) {}
      clearTimeout(library.hydrateTimer);
      library.hydrateTimer = null;
    }
    if (barResizeObserver) { try { barResizeObserver.disconnect(); } catch (e) {} barResizeObserver = null; }
    observedBarParents.clear();
    if (scanObserver) { try { scanObserver.disconnect(); } catch (e) {} scanObserver = null; }
  }

  function observeBarParent(parent) {
    if (!parent || !barResizeObserver || document.hidden || observedBarParents.has(parent)) return;
    try {
      observedBarParents.add(parent);
      barResizeObserver.observe(parent);
    } catch (e) {}
  }

  function pruneBarObservers() {
    if (!barResizeObserver) return;
    for (const parent of Array.from(observedBarParents)) {
      if (parent.isConnected && parent.querySelector(".eagle-bar-wrap")) continue;
      try { barResizeObserver.unobserve(parent); } catch (e) {}
      observedBarParents.delete(parent);
    }
  }

  function boot() {
    log("脚本已加载 v3.6.5");
    injectCSS();
    loadLibraryIndex();
    runMediaScan();
    startRuntimeLoops();
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        refreshOwnedMetrics();
        if (eagleTipOwner && eagleTipEl) placeTipBubble(eagleTipOwner, eagleTipEl);
      }, 150);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        startRuntimeLoops();
        runMediaScan();
        refreshOwnedMetrics();
        tickLibraryAndButtons().catch(() => {});
      } else stopRuntimeLoops();
    });
    window.addEventListener("scroll", () => hideButtonTip(), true);
    window.addEventListener("focus", () => {
      if (Date.now() - library.lastRefresh > 1200) tickLibraryAndButtons().catch(() => {});
    });
    registerMenu();
  }

  // Register Tampermonkey menu entries as a reliable fallback to the action-bar gear.
  function registerMenu() {
    try {
      if (typeof GM_registerMenuCommand !== "function") return;
      GM_registerMenuCommand("Eagle 收藏设置", function () {
        const art = document.querySelector("article");
        openSettingsPanel(art);
      });
      GM_registerMenuCommand("保存当前帖子到 Eagle", function () {
        const art = document.querySelector("article");
        if (!art) return;
        const w = ownedWrap(art);
        const btn = w && w.querySelector(".eagle-bar-btn");
        if (btn) btn.click();
      });
    } catch (e) {}
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.__eagleMedia = {
    videos: () => Array.from(mediaIdToUrl.entries()),
    images: () => Array.from(imageUrlSet),
    perfStats: () => ({
      scans: scanCount, incrementalScans: incrementalScans, lastScanMs: lastScanMs, pendingArticles: pendingArticles.size,
      videoCache: mediaIdToUrl.size, imageCache: imageUrlSet.size, perfCache: seenPerf.size,
      observerActive: !!scanObserver,
      libraryPages: library.nextPage, libraryLoaded: library.loaded, libraryHasMore: library.hasMore,
      libraryComplete: !!(library.loaded && !library.hasMore && !library.loading && !library.loadingMore),
      libraryIndexed: library.items.size, activeBarObservers: observedBarParents.size,
    }),
    targets: (a) => collectTargets(a || document.querySelector("article")),
    media: (a) => collectMedia(a || document.querySelector("article")),
    statusInfo: (a) => getStatusInfo(a || document.querySelector("article")),
    meta: (a, u) => metaForArticle(a || document.querySelector("article"), u || ""),
    toOriginalImage,
    idOf: mediaIdOf,
    rescan: () => { scanScripts(); scanPerformance(); scanDomImages(); injectAll(); },
    save: (u, extra) => {
      const a = document.querySelector("article");
      return saveToEagle(u, buildName(a, u), extra, a);
    },
    saved: () => Array.from(library.items.values()),
    libraryStats: () => ({
      loaded: library.loaded,
      items: library.items.size,
      mediaKeys: library.mediaItems.size,
      names: library.nameItems.size,
      statuses: library.status.size,
      lastRefresh: library.lastRefresh,
    }),
    refreshLibrary: (limit) => refreshLibrary(limit || 100),
    tick: () => tickLibraryAndButtons(),
    setAsk: (v) => setCfg("askCategory", !!v),
    getAsk: () => getCfg("askCategory"),
    cfg: () => Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, getCfg(k)])),
    openSettings: () => openSettingsPanel(document.querySelector("article")),
    // Test hook: shorten confirmation timeouts to avoid 45 second waits.
    setConfirmTimeout: (ms, intervalMs) => {
      if (ms) CONFIRM_TIMEOUT_MS = ms;
      if (intervalMs) CONFIRM_INTERVAL_MS = intervalMs;
    },
    reloadLibrary: () => {
      library.loaded = false;
      savedIds.clear();
      library.items.clear();
      library.mediaItems.clear();
      library.nameItems.clear();
      library.status.clear();
      return loadLibraryIndex();
    },
    // Diagnostics: snapshot key state for missing panels or buttons.
    diag: () => {
      const articles = Array.from(document.querySelectorAll("article"));
      const withMedia = articles.filter((a) => {
        try { return !!a.querySelector("video") || !!a.querySelector('img[src*="pbs.twimg.com/media/"]'); } catch (e) { return false; }
      });
      const styleEl = document.getElementById("eagle-save-style");
      const mask = document.getElementById("eagle-panel-mask");
      const gear = document.querySelector(".eagle-gear");
      let gearInfo = null;
      if (gear) {
        const r = gear.getBoundingClientRect();
        const cs = getComputedStyle(gear);
        gearInfo = {
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
          parentClass: gear.parentElement && gear.parentElement.className,
        };
      }
      return {
        // Read the real version from GM_info instead of hardcoding a stale one.
        version: (function () {
          try {
            if (typeof GM_info !== "undefined" && GM_info && GM_info.script && GM_info.script.version) {
              return GM_info.script.version;
            }
          } catch (e) {}
          return "unknown";
        })(),
        url: location.href,
        styleInjected: !!styleEl,
        styleLength: styleEl ? styleEl.textContent.length : 0,
        articles: articles.length,
        articlesWithMedia: withMedia.length,
        barWraps: document.querySelectorAll(".eagle-bar-wrap").length,
        waitingButtons: document.querySelectorAll(".eagle-bar-btn.eagle-waiting").length,
        savedButtons: document.querySelectorAll(".eagle-bar-btn.eagle-saved").length,
        library: {
          loaded: library.loaded, items: library.items.size, statuses: library.status.size,
          names: library.nameItems.size, mediaKeys: library.mediaItems.size,
        },
        gearFound: !!gear,
        gear: gearInfo,
        panelOpen: !!mask,
        panelZ: mask ? getComputedStyle(mask).zIndex : null,
        cfg: Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, getCfg(k)])),
      };
    },
  };
})();
