---
name: farmslot-drop
description: Share interactive HTML explanations, live sandboxed boards, reports, SVG diagrams, Markdown specs, images, links, and copy-ready snippets to Farmslot Drops across Command Center and Companion. Trigger before authoring whenever pointing at a diagram or passage would help the reader ask a follow-up, even if the answer fits in Chat.
compatibility: Claude, Codex, Cursor, Pi, and Markdown skill runners with shell access
metadata:
  package: '@farmslot/skills'
allowed-tools: Bash(farmslot:*)
---

# Farmslot Drop

Push interactive HTML explanations, live sandboxed boards and reports, SVG diagrams, Markdown specs, images (`html`, `svg`, `md`, `png`, `jpg`, `webp`), links, or copy-ready snippets directly to **Farmslot Drops** in Command Center (`#drops`) and Companion (`/drops`).

## When to Use

- **Interactive explanations (first-class default)**: trigger this skill **before authoring** whenever pointing at a diagram, flow, state machine, or structured passage would help the reader ask a targeted follow-up — **even if the answer would fit in Chat**. A small self-contained HTML diagram with stable node, arrow, and section IDs lets the reader tap an edge or passage (for example, `"What happens if #edge-client-gateway disconnects?"`) instead of re-describing the architecture in prose.
- **Explicit invocation**: also use whenever the user explicitly invokes `farmslot-drop` or asks for a board, decision comparison, status table, architecture diagram, or formatted report.
- **Direct uploads unchanged**: direct file pushes (`--file`), links (`--link`), and copy-ready stdin snippets work the same way without requiring an HTML wrapper.

## Feedback Intents

When a reader replies with feedback or points at a node, arrow, or passage in a Drop, honor three distinct intents:

- **Ask**: answer the question directly in Chat and **leave the artifact unchanged** (do not republish the slug).
- **Change**: revise the artifact to address the edit and republish to **the same `--slug`** so `/drops/<slug>` and the review thread stay intact.
- **Explore**: expand the selected detail (for example failure modes, edge cases, or deeper sub-steps for the tapped node, arrow, or passage) — either by enriching a focused drill-down section on the same slug or by linking a companion drop when deeper detail would crowd the overview.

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
- **Opaque origin (no `allow-same-origin`)**: `localStorage`, `sessionStorage`, and `document.cookie` are blocked. Keep interactive UI state (filters, theme toggles, selected nodes/edges) in memory or DOM attributes.
- **Zero external network access**: `default-src 'none'` blocks external CDN scripts, stylesheets, fonts, images, `fetch()`, `XMLHttpRequest`, and `WebSocket` calls. Inline all CSS, JS, and SVG (or `data:` URIs) within the **5 MiB** file budget.

## Responsive HTML Authoring Playbook

Every HTML drop should read cleanly on both a **390 CSS px** phone viewport and a **1440 CSS px** desktop pane on the first draft:

1. **Responsive shell with zero horizontal page overflow**:
   - Include `<meta charset="utf-8" />` and `<meta name="viewport" content="width=device-width, initial-scale=1" />`.
   - Use `box-sizing: border-box`, fluid containers (`width: 100%; max-width: 1120px; margin: 0 auto`), responsive CSS grids (`repeat(auto-fit, minmax(min(100%, 260px), 1fr))`), and `min-width: 0` on flex and grid items.
   - Keep `document.documentElement.scrollWidth <= window.innerWidth` at 390 px and 1440 px.
2. **Stable section, node, and edge IDs**:
   - Put deterministic lowercase kebab-case `id="..."` attributes on every major `<section>`, decision option, table section, diagram block, SVG node (`id="node-..."`), and SVG edge/arrow (`id="edge-..."`).
   - Keep IDs stable across same-slug updates so reviewers can tap or cite exact `#section-id`, `#node-...`, or `#edge-...` targets directly in Ask, Change, or Explore follow-ups.
3. **Semantic headings and landmarks**:
   - Use `<header>`, `<nav aria-label="...">`, `<main id="main">`, `<section aria-labelledby="...">`, and `<footer>`, plus a keyboard skip link (`<a class="skip-link" href="#main">Skip to main content</a>`).
   - Use one `<h1>` per page and sequential `<h2>` → `<h3>` levels without skipping heading ranks.
4. **Wrapping paths, hashes, and code**:
   - Apply `overflow-wrap: anywhere; word-break: break-word;` to `code`, file paths, commit hashes, and URLs so long identifiers wrap cleanly inside narrow 390 px cards instead of overflowing the page.
5. **Table-local horizontal scroll**:
   - Never let a wide `<table>` push the document wider than the viewport. Wrap wide tables in a dedicated scroll container (`overflow-x: auto; max-width: 100%`) with `role="region"`, `aria-label="..."`, and `tabindex="0"` so touch and keyboard users scroll only the table.
6. **Titled responsive SVGs with tappable nodes and edges**:
   - Inline static diagrams as `<svg viewBox="..." role="img" aria-labelledby="<title-id> <desc-id>">` containing explicit `<title>` and `<desc>` elements whose IDs match `aria-labelledby`.
   - For interactive diagrams that contain focusable or clickable SVG nodes and edges, use `role="group"` (never `role="img"`, which hides descendant buttons from assistive technology) with `aria-labelledby="<title-id> <desc-id>"`.
   - Omit fixed pixel `width` attributes; style SVGs with `width: 100%; height: auto; display: block` and CSS custom properties so strokes, fills, and labels remain crisp in both light and dark themes.
   - Keep `viewBox` width compact (for example `<= 460` units for stacked mobile-friendly diagrams) and use generous SVG text sizes so scaled labels stay legible (`>= 11 CSS px`) at **390 px** as well as **1440 px**.
   - On interactive explanation diagrams, give every node (`id="node-..."`) and arrow (`id="edge-..."`) a generous transparent hit target (`stroke-width: 24` on edges), `role="button"`, `tabindex="0"`, `aria-label`, and `aria-pressed` so readers can tap or Tab+Enter an arrow directly to inspect failure modes and cite its ID.
7. **Visible keyboard focus**:
   - Provide a high-contrast `:focus-visible` outline (`outline: 2px solid var(--focus); outline-offset: 2px`) on every link, button, `<summary>`, scrollable table region, and interactive SVG node or edge. Never use `outline: none` or `outline: 0` without a visible replacement.
8. **Readable light and dark themes**:
   - Declare `color-scheme: light dark;` and semantic CSS custom properties (`--bg`, `--surface`, `--text`, `--muted`, `--border`, `--accent`, `--accent-fg`, `--focus`, status tokens) with a readable light baseline and `@media (prefers-color-scheme: dark)` overrides.
   - Always pair filled accent backgrounds (`--accent`) with a dedicated contrasting foreground token (`--accent-fg`, for example dark ink on light blue in dark mode) so buttons and skip links maintain WCAG AA contrast in both themes.
   - If you add a theme toggle button, apply a `data-theme="light" | "dark"` attribute on `<html>` in memory (never `localStorage`) and reflect state with `aria-pressed`.
9. **Inline assets only and content hygiene**:
   - Inline all CSS, JS, and SVG; avoid CDN links, `@import`, relative media paths, external fonts, and `fetch()` calls; stay under **5 MiB**.
   - Keep `--label` concise (max 120 chars) and never embed credentials, API tokens, or raw `?_fs_drop=` grant URLs in dropped content.

## Worked Standalone HTML Examples

Use these self-contained, single-file examples as starting points or structural references:

- [Interactive Explanation (`examples/interactive-explanation.html`)](examples/interactive-explanation.html) — interactive system walkthrough with stable SVG node (`#node-*`) and tappable arrow/edge (`#edge-*`) IDs so a reader can tap an arrow (for example `"What happens if this disconnects?"`), inspect failure behavior inline, and follow up with Ask, Change, or Explore intents.
- [Decision Comparison (`examples/decision-comparison.html`)](examples/decision-comparison.html) — side-by-side option cards with stable IDs, expandable rationale disclosures, wrapping file paths, a titled inline SVG score overview, and a table-local scrollable trade-off matrix.
- [Status Table (`examples/status-table.html`)](examples/status-table.html) — release readiness board with in-memory keyboard-accessible status filters, high-contrast status pills, wrapping artifact paths and hashes, and a keyboard-scrollable wide status table.
- [Architecture Diagram (`examples/architecture-diagram.html`)](examples/architecture-diagram.html) — titled responsive inline SVG pipeline diagram with stable node and edge IDs, themed with CSS variables, interactive keyboard-accessible stage callouts, wrapping contract paths, and a boundary summary table.

## Quick Pre-Drop Checklist

- [ ] Renders with zero horizontal page overflow at **390 px** and **1440 px**.
- [ ] Every major section, card, SVG node (`#node-*`), and SVG edge (`#edge-*`) has a stable `id="..."` and sequential semantic headings.
- [ ] Long file paths and hashes wrap cleanly; wide tables scroll inside a local `tabindex="0"` scroll container.
- [ ] Inline `<svg>` elements declare `viewBox`, `<title>`, `<desc>`, and `role="img"` (static) or `role="group"` (interactive), with readable labels at 390 px.
- [ ] Tabbing through controls and interactive SVG targets shows visible `:focus-visible` rings; both light and dark themes are readable.
- [ ] Zero external requests (no CDN scripts/styles/fonts or `fetch()`); file size is under **5 MiB**.
- [ ] Pushed with a reusable `--slug` and shared via `viewUrl` (never a raw `?_fs_drop=` grant link).
