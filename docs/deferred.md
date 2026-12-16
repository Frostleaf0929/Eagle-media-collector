# Deferred improvements

Tracked after the v3.5.0 review. Not part of the current quick-fix branch.

- Native action-bar integration: keep Eagle and Settings in the SAME original action row next to Share (never add a new row/position). If a reproducible layout mismatch is captured, consider independent per-button native slots within that row. Revisit only with real DOM diagnostics from both legacy Zen and new X-web, including `<use>` sprite nodes, parent flex/grid properties, and before/after rects.
- Per-action-bar `ResizeObserver`: current refresh runs on window resize, visibility change, and the background poll; add scoped observers if real responsive drift is observed.
- Quoted-post standalone button for quote cards without their own native action bar: current architecture cannot inject an independent button there without changing layout; parent saves never absorb quoted media. A separate explicit quote-save control can be designed if required.
- Extension patch hardening: verify anchor match counts before writing patched copies, write to a staging directory, and distinguish tested Eagle extension versions from merely expected-compatible versions.
- Full real-environment acceptance: manual verification on X, Eagle, Edge, and Zen (including toolbar rendering, drag-to-Eagle original images, dark/light themes, and notifications) remains required after local userscript install.
- Upstream PR creation: intentionally not performed by this branch; user reviews locally first.
