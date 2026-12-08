# Command Center Code Quality Notes

> **Canonical repo-wide quality guide:** See [`CODE_QUALITY.md`](../../CODE_QUALITY.md) at the repository root for the 2-Layer Deterministic Quality Architecture, GitHub Actions workflows (`farmslot-quality.yml`, `farmslot-full-quality.yml`, `repository-hygiene.yml`), ratchets, and pre-PR gates.

This document tracks Command Center-specific UI and gateway conventions.

## UI Review Checklist

- **Layout stability:** A visible layout jump during load, polling, error, reconnect, or notice changes is a blocking finding in Command Center and Companion. Reserve final-size slots or use overlays.
- **Strict HTML boundary (`SafeHtml`):** Never import `unsafeHTML` directly in UI components or assign hand-assembled template strings to `.innerHTML`. Route `unsafeHTML` rendering through [`ui/src/utils/safe-html.ts`](ui/src/utils/safe-html.ts) (`sanitizeHtml` / `renderSafeHtml`), keep any Lit `.innerHTML` markdown binding strictly on DOMPurify-sanitized `renderChatMarkdown()` output, or build DOM elements via Lit templates / `textContent`.
- **Credential hygiene:** Plaintext passwords must never be written to `document.cookie`. Person sessions (`fsa_*`) use `Authorization` headers and short-lived signed grants for media and Drops; `syncBrowserHttpAuthCookie` is restricted to session-scoped `SameSite=Strict` cookies for same-origin non-person (`service`/`node`) tokens.
- **Unified URL & shareable-link contract:** Register every route and persistent view/filter/panel query parameter in [`packages/protocol/src/surfaces/view-links.ts`](../../packages/protocol/src/surfaces/view-links.ts) (via `view-links-schema.ts` / `view-state.ts`), keep parameter names identical across Command Center and Companion, avoid raw `location.hash` / `history.pushState` / `history.replaceState` mutations outside `ui/src/utils/url-state.ts` and `ui/src/utils/view-state.ts`, and verify with `yarn quality:view-links`.
- **Browser validation:** Verify UI changes in Chrome via CDP (`apps/command-center/scripts/cdp.mjs`), not just TypeScript compilation.

## Scoped Command Center Commands

Run from the repository root:

```bash
yarn --cwd apps/command-center typecheck
yarn --cwd apps/command-center test:ui
yarn --cwd apps/command-center/ui build
yarn lint:type-escapes
```

For full PR validation, use root `yarn ci:local` or `yarn quality` (documented in [`../../CODE_QUALITY.md`](../../CODE_QUALITY.md)).

### Pruning Ratchet Baselines

When refactoring removes legacy ESLint or type-escape entries, prune stale entries rather than leaving them in baselines (CI enforces `--strict-stale`):

```bash
node apps/command-center/scripts/check-type-escape-ratchet.mjs --write-baseline > apps/command-center/scripts/type-escape-baseline.json
node scripts/quality/check-eslint-ratchet.mjs --write-baseline > scripts/quality/eslint-baseline.json
```

## URL State Convention

Shared hash/query helpers live in [`ui/src/utils/url-state.ts`](ui/src/utils/url-state.ts) and context-configured view-state bindings in [`ui/src/utils/view-state.ts`](ui/src/utils/view-state.ts). New view code must use those utilities instead of hand-parsing `location.hash`, calling raw `history.pushState`/`history.replaceState`, or constructing ad-hoc `URLSearchParams` from hash slices. Every route and query parameter must be registered in [`packages/protocol/src/surfaces/view-links.ts`](../../packages/protocol/src/surfaces/view-links.ts) (and match Companion parameter names where shared) so Desktop `Copy link` and Companion deep links never drift — enforced deterministically by `yarn quality:view-links`. Keep defaults omitted and never store credentials, hover/busy flags, or unsaved private form inputs in the URL.

## Typing & Modularity Conventions

- Prefer narrow named interfaces/types and focused `tsx` unit tests beside extracted helper modules.
- Zero new `any`, `as any`, `as unknown`, `@ts-ignore`, or swallowed exceptions (`catch {}` / `.catch(() => {})`).
- When touching a large file (flagged by `yarn quality:large-files`, such as `slot-view.ts`, `run-detail.ts`, `family-observability.ts`, `native-session-view.ts`, or large gateway modules), extract pure model, URL-state, or domain owner modules rather than adding to the host file.
- For gateway internals, import focused owner modules directly after extraction; keep compatibility façades only for deliberate public or runtime entrypoints.
