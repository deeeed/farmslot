# Copied from T3 Code

These files are copied from [T3 Code](https://github.com/pingdotgg/t3code) (MIT, see `LICENSE`), `packages/shared/src` at commit `b8c2cfad`:

- `path.ts` (from `path.ts`)
- `file-links.ts` (from `fileLinks.ts`)
- `markdown-links.ts` (from `markdownLinks.ts`)

Changes from upstream: formatted with this repository's Prettier, import specifiers end in `.js`, Unicode combining diacritics range uses `\u0300-\u036f`, and the two `catch` blocks handle only the error they expect (`URIError`, `TypeError`) and rethrow anything else. Shared across Command Center UI and Companion via `@farmslot/protocol/t3-links`.
