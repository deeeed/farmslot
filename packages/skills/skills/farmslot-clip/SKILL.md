---
name: farmslot-clip
description: Share copy-ready snippets, links, and sandboxed HTML, SVG, Markdown, or image artifacts to Farmslot Clipboard across Command Center and Companion
compatibility: Claude, Codex, Cursor, Pi, and Markdown skill runners with shell access
metadata:
  package: '@farmslot/skills'
allowed-tools: Bash(farmslot:*)
---

# Farmslot Clip

Push copy-ready text, links, or self-contained visual artifacts (`html`, `svg`, `md`, `png`, `jpg`, `webp`) directly to the operator's Farmslot Clipboard in Command Center and Companion.

## When to Use

Use `farmslot clip` whenever a visual board, diagram, HTML report, Markdown summary, screenshot, or copy-ready snippet is easier to inspect on phone or desktop than raw terminal output.

## Commands

### Share a sandboxed artifact file (HTML / SVG / Markdown / Image)

```bash
farmslot clip --file ./report.html \
  --label "Daily Ops Board" \
  --slug ops-board \
  --tag ops --tag daily
```

- Supported extensions: `.html`, `.htm`, `.svg`, `.md`, `.png`, `.jpg`, `.jpeg`, `.webp`.
- Maximum file size: **5 MiB**.
- Pass `--slug <slug>` (lowercase `[a-z0-9][a-z0-9-]{0,63}`) for live-updating canonical pages: pushing again with the same slug updates the artifact in place and keeps its `/clips/<slug>` URL stable.
- Pass repeatable `--tag <tag>` (up to 8 lowercase tags) for quick filtering.
- The CLI prints the gateway viewer URL (`<gateway>/clips/<slug-or-id>`) and includes `url` in `--json` output.

### Share a link or text snippet

```bash
farmslot clip --link "https://github.com/owner/repo/pull/123" --label "Ready for review"
echo "copy-ready command or draft" | farmslot clip --label "Release command" --tag release
```

## Source Attribution

`farmslot clip` automatically records which lane or agent sent the clip:

1. Explicit `--source <name>` and `--source-kind <tmux|copilot|worker|cli>` override auto-detection.
2. Otherwise `FARMSLOT_SESSION_LABEL` / `FARMSLOT_RUN_ID` (`copilot` / `worker`), then active `tmux` session (`tmux`), then `cli`.

## Artifact Authoring Rules

- Make HTML and SVG artifacts **self-contained**: inline CSS and JS directly in the file.
- Gateway serves artifacts inside a strict sandbox (`Content-Security-Policy: sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; script-src 'unsafe-inline'`). External CDN scripts, stylesheets, and `fetch()` calls are blocked by design.
- Keep artifact titles concise (`--label`, max 120 chars) and avoid embedding credentials or secrets in clipped content.
