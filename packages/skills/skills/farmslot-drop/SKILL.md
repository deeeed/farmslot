---
name: farmslot-drop
description: Share live sandboxed HTML boards, reports, SVG diagrams, Markdown specs, images, links, and copy-ready snippets to Farmslot Drops across Command Center and Companion
compatibility: Claude, Codex, Cursor, Pi, and Markdown skill runners with shell access
metadata:
  package: '@farmslot/skills'
allowed-tools: Bash(farmslot:*)
---

# Farmslot Drop

Push live sandboxed HTML boards and reports, SVG diagrams, Markdown specs, images (`html`, `svg`, `md`, `png`, `jpg`, `webp`), links, or copy-ready snippets directly to **Farmslot Drops** in Command Center (`#drops`) and Companion (`/drops`).

## When to Use

Use `farmslot drop` whenever a decision comparison, status table, architecture diagram, Markdown summary, screenshot, link, or copy-ready snippet is faster to inspect on phone or desktop than raw terminal output.

## Commands

### Share a sandboxed artifact file (HTML / SVG / Markdown / Image)

```bash
farmslot drop --file ./report.html \
  --label "Daily Ops Board" \
  --slug ops-board \
  --tag ops --tag daily
```

- Supported extensions: `.html`, `.htm`, `.svg`, `.md`, `.png`, `.jpg`, `.jpeg`, `.webp`.
- Maximum file size: **5 MiB**.
- **Reuse `--slug <slug>`** (lowercase `[a-z0-9][a-z0-9-]{0,63}`) for iterative drafts: pushing again with the same slug updates the drop in place and keeps its `/drops/<slug>` path and review thread stable.
- Pass repeatable `--tag <tag>` (up to 8 lowercase tags) for filtering.
- **Share `viewUrl`, never a raw grant**: in chat, link the CLI's `viewUrl`, for example `[Daily Ops Board](farmslot://view/#drops?drop=ops-board)`. Command Center and Companion open it using the reader's own gateway access. The authenticated HTTP `url` remains available to authorized clients. Never copy or share a temporary `?_fs_drop=` grant URL.

### Share a link or text snippet

```bash
farmslot drop --link "https://github.com/owner/repo/pull/123" --label "Ready for review"
echo "copy-ready command or draft" | farmslot drop --label "Release command" --tag release
```

## Source Attribution

`farmslot drop` automatically records which lane or agent sent the drop:

1. Explicit `--source <name>` and `--source-kind <tmux|copilot|worker|cli>` override auto-detection.
2. Otherwise `FARMSLOT_SESSION_LABEL` / `FARMSLOT_RUN_ID` (`copilot` / `worker`), then active `tmux` session (`tmux`), then `cli`.

## Live Sandbox and CSP

The gateway serves live drop content (`/api/drops/:id/content`) inside an opaque-origin sandbox with this `Content-Security-Policy`:

```text
Content-Security-Policy: sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; script-src 'unsafe-inline'; frame-ancestors <allowed-origins>
```

The viewer iframe mirrors `sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"`. Design every HTML/SVG artifact around these boundaries:

- **Popups escape sandbox**: live frames allow `target="_blank" rel="noopener noreferrer"` links to open in a new tab outside the sandbox.
- **Opaque origin (no `allow-same-origin`)**: `localStorage`, `sessionStorage`, and `document.cookie` are blocked. Keep interactive UI state (filters, theme toggles, selected tabs) in memory or DOM attributes.
- **Zero external network access**: `default-src 'none'` blocks external CDN scripts, stylesheets, fonts, images, `fetch()`, `XMLHttpRequest`, and `WebSocket` calls. Inline all CSS, JS, and SVG (or `data:` URIs) within the **5 MiB** file budget.

## Responsive HTML Authoring Playbook

Every HTML drop should read cleanly on both a **390 CSS px** phone viewport and a **1440 CSS px** desktop pane on the first draft:

1. **Responsive shell with zero horizontal page overflow**:
   - Include `<meta charset="utf-8" />` and `<meta name="viewport" content="width=device-width, initial-scale=1" />`.
   - Use `box-sizing: border-box`, fluid containers (`width: 100%; max-width: 1120px; margin: 0 auto`), responsive CSS grids (`repeat(auto-fit, minmax(min(100%, 260px), 1fr))`), and `min-width: 0` on flex and grid items.
   - Keep `document.documentElement.scrollWidth <= window.innerWidth` at 390 px and 1440 px.
2. **Stable section IDs**:
   - Put deterministic lowercase kebab-case `id="..."` attributes on every major `<section>`, decision option, table section, and diagram block (for example `id="summary"`, `id="option-local-blobs"`, `id="service-checks"`, `id="pipeline-diagram"`).
   - Keep section IDs stable across same-slug updates so reviewers can cite `#section-id` directly in feedback notes.
3. **Semantic headings and landmarks**:
   - Use `<header>`, `<nav aria-label="...">`, `<main id="main">`, `<section aria-labelledby="...">`, and `<footer>`, plus a keyboard skip link (`<a class="skip-link" href="#main">Skip to main content</a>`).
   - Use one `<h1>` per page and sequential `<h2>` → `<h3>` levels without skipping heading ranks.
4. **Wrapping paths, hashes, and code**:
   - Apply `overflow-wrap: anywhere; word-break: break-word;` to `code`, file paths, commit hashes, and URLs so long identifiers wrap cleanly inside narrow 390 px cards instead of overflowing the page.
5. **Table-local horizontal scroll**:
   - Never let a wide `<table>` push the document wider than the viewport. Wrap wide tables in a dedicated scroll container (`overflow-x: auto; max-width: 100%`) with `role="region"`, `aria-label="..."`, and `tabindex="0"` so touch and keyboard users scroll only the table.
6. **Titled responsive SVGs**:
   - Inline diagrams as `<svg viewBox="..." role="img" aria-labelledby="<title-id> <desc-id>">` containing explicit `<title>` and `<desc>` elements whose IDs match `aria-labelledby`.
   - Omit fixed pixel `width` attributes; style SVGs with `width: 100%; height: auto; display: block` and CSS custom properties so strokes, fills, and labels remain crisp in both light and dark themes.
   - Keep `viewBox` width compact (for example `<= 460` units for stacked mobile-friendly diagrams) and use generous SVG text sizes so scaled labels stay legible (`>= 11 CSS px`) at **390 px** as well as **1440 px**.
7. **Visible keyboard focus**:
   - Provide a high-contrast `:focus-visible` outline (`outline: 2px solid var(--focus); outline-offset: 2px`) on every link, button, `<summary>`, and scrollable table region. Never use `outline: none` or `outline: 0` without a visible replacement.
8. **Readable light and dark themes**:
   - Declare `color-scheme: light dark;` and semantic CSS custom properties (`--bg`, `--surface`, `--text`, `--muted`, `--border`, `--accent`, `--accent-fg`, `--focus`, status tokens) with a readable light baseline and `@media (prefers-color-scheme: dark)` overrides.
   - Always pair filled accent backgrounds (`--accent`) with a dedicated contrasting foreground token (`--accent-fg`, for example dark ink on light blue in dark mode) so buttons and skip links maintain WCAG AA contrast in both themes.
   - If you add a theme toggle button, apply a `data-theme="light" | "dark"` attribute on `<html>` in memory (never `localStorage`) and reflect state with `aria-pressed`.
9. **Inline assets only and content hygiene**:
   - Inline all CSS, JS, and SVG; avoid CDN links, `@import`, relative media paths, external fonts, and `fetch()` calls; stay under **5 MiB**.
   - Keep `--label` concise (max 120 chars) and never embed credentials, API tokens, or raw `?_fs_drop=` grant URLs in dropped content.

## Worked Standalone HTML Examples

Use these self-contained, single-file examples as starting points or structural references:

- [Decision Comparison (`examples/decision-comparison.html`)](examples/decision-comparison.html) — side-by-side option cards with stable IDs, expandable rationale disclosures, wrapping file paths, a titled inline SVG score overview, and a table-local scrollable trade-off matrix.
- [Status Table (`examples/status-table.html`)](examples/status-table.html) — release readiness board with in-memory keyboard-accessible status filters, high-contrast status pills, wrapping artifact paths and hashes, and a keyboard-scrollable wide status table.
- [Architecture Diagram (`examples/architecture-diagram.html`)](examples/architecture-diagram.html) — titled responsive inline SVG pipeline diagram themed with CSS variables, interactive keyboard-accessible stage callouts, wrapping contract paths, and a boundary summary table.

## Quick Pre-Drop Checklist

- [ ] Renders with zero horizontal page overflow at **390 px** and **1440 px**.
- [ ] Every major section, card, and diagram has a stable `id="..."` and sequential semantic headings.
- [ ] Long file paths and hashes wrap cleanly; wide tables scroll inside a local `tabindex="0"` scroll container.
- [ ] Inline `<svg>` elements declare `viewBox`, `role="img"`, `<title>`, and `<desc>`.
- [ ] Tabbing through controls shows visible `:focus-visible` rings; both light and dark themes are readable.
- [ ] Zero external requests (no CDN scripts/styles/fonts or `fetch()`); file size is under **5 MiB**.
- [ ] Pushed with a reusable `--slug` and shared via `viewUrl` (never a raw `?_fs_drop=` grant link).
