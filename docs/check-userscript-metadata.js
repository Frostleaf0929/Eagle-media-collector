// Validate userscript metadata against Greasy Fork import requirements.
//
// Why this checker exists:
// ---------------
// An import once failed with empty @description errors for locales whose
//     @description:zh-TW不能为空字符, @description:ja不能为空字符
// names and descriptions were present. Greasy Fork's source revealed three
// interacting rules (greasyfork-org/greasyfork):
//
//   1. app/models/script.rb:130-143
//   1. Every localized @name requires a matching @description.
//   2. app/models/script.rb:832-833
//   2. `next if meta_locale == locale`: a locale equal to the script's detected
//      default language is skipped and gets no description record.
//   3. app/models/concerns/detects_locale.rb
//   3. DetectLanguage guesses the default from the first 1000 characters.
//
// A Japanese @name with Japanese text in the first 1000 chars could therefore
// be detected as Japanese and rejected for a missing Japanese description.
// @name:ja 与 @description:ja），足以构成误判。
//
// Related limit (app/models/script.rb):
//     MAX_LENGTHS = { name: 100, description: 500 }
// Oversized fields are silently truncated.
//
// This checker locks these rules in to prevent regressions.
//
// Usage: node docs/check-userscript-metadata.js [script path]
// Defaults to ../save-twitter-media-to-eagle.user.js

const fs = require("fs");
const path = require("path");

const DEFAULT = path.join(__dirname, "..", "save-twitter-media-to-eagle.user.js");
const file = process.argv[2] || DEFAULT;

// Greasy Fork limits (MAX_LENGTHS in app/models/script.rb).
const LIMITS = { name: 100, description: 500 };

// Locale detection reads only the first 1000 characters (detects_locale.rb).
const DETECT_WINDOW = 1000;

const KANA = /[\u3040-\u309f\u30a0-\u30ff]/g;

if (!fs.existsSync(file)) {
  console.error("找不到脚本：" + file);
  process.exit(2);
}

const text = fs.readFileSync(file, "utf8");
const m = /\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/.exec(text);
if (!m) {
  console.error("找不到 UserScript 元数据块。");
  process.exit(2);
}
const head = m[1];

// Parse into base[key] and loc[key][locale].
const base = {};
const loc = {};
for (const line of head.split(/\r?\n/)) {
  const mm = /^\s*\/\/\s*@([A-Za-z-]+)(?::([A-Za-z_-]+))?\s+(.*)$/.exec(line);
  if (!mm) continue;
  const key = mm[1];
  const l = mm[2];
  const val = mm[3].trim();
  if (l) {
    loc[key] = loc[key] || {};
    (loc[key][l] = loc[key][l] || []).push(val);
  } else {
    (base[key] = base[key] || []).push(val);
  }
}

let bad = 0;
const warn = [];

console.log("脚本：" + path.relative(process.cwd(), file));
console.log("");

// Check 1: required fields.
console.log("=== 1. 必需字段 ===");
for (const k of ["name", "namespace", "version", "description", "author", "license", "match", "run-at"]) {
  const has = (base[k] || []).length > 0;
  if (!has) bad++;
  console.log("  " + (has ? "OK  " : "!!  ") + "@" + k);
}

// Check 1b: each metadata item must occupy one line.
//
// A multiline value without `//` on later lines becomes JavaScript and causes
// Greasy Fork to report `Uncaught SyntaxError: Unexpected identifier`.
// Put multiline text in Greasy Fork's plain-text description field instead.
console.log("");
console.log("=== 1b. 元数据是否都写成单行 ===");
{
  // Any non-empty metadata line without // proves a wrapped value.
  const stray = [];
  head.split(/\r?\n/).forEach((l, i) => {
    if (l.trim() === "") return;
    if (!/^\s*\/\//.test(l)) stray.push({ n: i + 1, l: l.trim() });
  });
  if (stray.length === 0) {
    console.log("  OK  元数据块内每行都有 // 前缀，没有断行");
  } else {
    bad++;
    console.log("  !!  元数据块内有 " + stray.length + " 行没有 // 前缀 —— 说明上一行的值里混进了换行：");
    stray.forEach((s) => console.log("     第 " + s.n + " 行: " + s.l.slice(0, 80)));
    console.log("     换行后这些行会被当成 JavaScript 代码 → 报 Unexpected identifier");
    console.log("     修法：把多行说明移到 Greasy Fork 的「描述」文本框，元数据只留一句短的");
  }
}

// Check 2: length limits.
console.log("");
console.log("=== 2. 长度上限（超长会被静默截断）===");
for (const [k, limit] of Object.entries(LIMITS)) {
  const v = base[k] && base[k][0];
  if (!v) continue;
  const ok = v.length <= limit;
  if (!ok) bad++;
  console.log("  " + (ok ? "OK  " : "!!  ") + "@" + k + "  " + v.length + " / " + limit + " 字符" + (ok ? "" : "  → 会被截断"));
}
for (const [key, langs] of Object.entries(loc)) {
  for (const [l, vals] of Object.entries(langs)) {
    const limit = LIMITS[key];
    if (!limit) continue;
    const ok = vals[0].length <= limit;
    if (!ok) bad++;
    console.log("  " + (ok ? "OK  " : "!!  ") + "@" + key + ":" + l + "  " + vals[0].length + " / " + limit + " 字符" + (ok ? "" : "  → 会被截断"));
  }
}

// Check 3: localized name/description pairing.
console.log("");
console.log("=== 3. 本地化配对（有 @name:xx 就必须有 @description:xx）===");
const nameLangs = Object.keys(loc.name || {});
const descLangs = Object.keys(loc.description || {});
console.log("  @name 语言变体        : " + (nameLangs.join(", ") || "（无）"));
console.log("  @description 语言变体 : " + (descLangs.join(", ") || "（无）"));
for (const l of nameLangs) {
  const d = loc.description && loc.description[l];
  const ok = d && d[0] && d[0].length > 0;
  if (!ok) bad++;
  console.log("  " + (ok ? "OK  " : "!!  ") + "@description:" + l + (ok ? "  已配对" : "  缺失 → Greasy Fork 会拒绝导入"));
}
for (const l of descLangs) {
  if (!nameLangs.includes(l)) {
    bad++;
    console.log("  !! 有 @description:" + l + " 但没有 @name:" + l);
  }
}

// Check 4: locale-detection risk.
console.log("");
console.log("=== 4. 语言检测风险 ===");
const window = text.slice(0, DETECT_WINDOW);
const kanaInWindow = window.match(KANA) || [];
const nonBaseLangs = [...new Set([...nameLangs, ...descLangs])].filter((l) => l !== "en");

console.log("  前 " + DETECT_WINDOW + " 字符里的日文假名: " + kanaInWindow.length);

if (nonBaseLangs.length === 0) {
  console.log("  OK  只有基础语言，没有本地化变体 —— 不会触发该问题");
} else if (nonBaseLangs.length === 1) {
  console.log("  OK  只有一种本地化变体（" + nonBaseLangs[0] + "）—— 即使检测器判成它，");
  console.log("      @name 与 @description 同语言配对，校验仍能通过");
} else {
  warn.push("有 " + nonBaseLangs.length + " 种本地化变体：" + nonBaseLangs.join(", "));
  console.log("  !!  有 " + nonBaseLangs.length + " 种本地化变体（" + nonBaseLangs.join(", ") + "）");
  console.log("      检测器只会选中其中一个作为默认语言，那个语言的描述会被跳过建档；");
  console.log("      若其余语言的 @name 存在而同语言描述被跳过 → 导入被拒。");
  console.log("      建议只保留一种非基础语言。");
}

if (kanaInWindow.length > 0 && nonBaseLangs.includes("ja")) {
  console.log("  !!  前 " + DETECT_WINDOW + " 字符含假名且有 @name:ja / @description:ja ——");
  console.log("      容易被 DetectLanguage 判成 ja，正是本项目踩过的情形。");
}

// Check 5: minification/obfuscation prohibition.
console.log("");
console.log("=== 5. 是否被压缩混淆 ===");
const body = text.slice(m.index + m[0].length);
const longest = Math.max(...body.split(/\r?\n/).map((l) => l.length));
const compressed = longest > 5000;
if (compressed) bad++;
console.log("  " + (compressed ? "!!  " : "OK  ") + "最长代码行 " + longest + " 字符" + (compressed ? "  → 疑似压缩" : ""));

// Summary.
console.log("");
if (bad === 0 && warn.length === 0) {
  console.log("结论：元数据没有问题，可以导入 Greasy Fork。");
} else if (bad === 0) {
  console.log("结论：没有硬错误，但有 " + warn.length + " 项风险提示（见上）。");
} else {
  console.log("结论：有 " + bad + " 项会让 Greasy Fork 拒绝的问题，先修再导入。");
}
process.exit(bad === 0 ? 0 : 1);
