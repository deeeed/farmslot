# Farmslot code quality standard

Farmslot enforces a two-layer quality model across packages, services, and operator apps: deterministic static and runtime gates in CI, backed by independent cross-model review and executable recipes.

## Layer 1: Deterministic static and runtime gates

Automated, fail-closed checks guard every pull request (dependency-planned via `scripts/quality/pr-ci-plan.mjs`) and every `main` push:

| Gate                      | Command                                                       | Enforces                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Formatting                | `yarn format:check`                                           | Prettier over every workspace; pre-push runs CI's changed-file check                                                                                                    |
| ESLint baseline           | `yarn lint`                                                   | Root `eslint.config.mjs` with `--strict-stale` enforcement (`157` frozen issues across `147` entries)                                                                   |
| Type-escape baseline      | `yarn lint:type-escapes`                                      | Zero new production `any`, `as any`, `as unknown` across `26` workspace roots (`85` frozen occurrences across `54` entries, `--strict-stale`)                           |
| Typechecking              | `yarn typecheck`                                              | Command Center (protocol, recipe runner, gateway, node, UI, CLI) and Companion TypeScript checks                                                                        |
| Workspace structure       | `yarn quality:structure`                                      | Package and service README, script, and path consistency                                                                                                                |
| Import-boundary DAG       | `yarn quality:imports`                                        | Strict `packages/*` -> `services/*` / `apps/*` dependency direction                                                                                                     |
| Layer boundaries          | `yarn quality:boundaries`                                     | AST guards for gateway domain/methods, Companion routes/AsyncStorage, CC components/browser globals, and pure `packages/protocol` (`0` violations across `1,298` files) |
| Large-file cap            | `yarn quality:large-files`                                    | Blocking file-size limit: `<= 500` LOC production code, `<= 1,000` LOC docs/data (`628` frozen legacy files, `0` new or grown)                                          |
| Function complexity       | `yarn quality:complexity`                                     | Blocking TS AST check across `26` roots: `<= 120` LOC and `<= 25` cyclomatic complexity (`1,242` frozen legacy functions across `3,810` files)                          |
| Cross-app clones          | `yarn quality:clones`                                         | Blocking AST-tokenized clone detector (`>= 25` normalized lines) between Companion (`737` files) and Command Center UI (`768` files): `0` blocks across `0` pairs       |
| Swallowed exceptions      | `yarn quality:swallowed-exceptions`                           | Blocking AST check forbidding new bare `.catch(() => {})` or empty `catch {}` across `26` roots (`332` frozen occurrences across `189` file/kind entries)               |
| Orphan probes             | `yarn quality:orphan-probes`                                  | Verifies every probe file under `apps/command-center/probes` and `apps/command-center/scripts/probes` is referenced (`0` orphans across `57` probes)                    |
| Cold-start bundle budget  | `yarn quality:bundle-budget:ci`                               | Builds Command Center UI and enforces `scripts/quality/bundle-budget.json` raw/gzip byte ceilings and forbidden eager vendor/content checks                             |
| Docs and repo hygiene     | `yarn quality:docs-hygiene`                                   | Blocks tracked `.omc`/`.omx`/`*.tmp` scratch files, new docs media outside `docs/assets/`, and `> 200 KB` docs JSON (`1` frozen media, `0` large JSON)                  |
| Retired scripts           | `yarn quality:retired-scripts`                                | Verifies `20` retired scripts stay removed                                                                                                                              |
| Authorization conformance | `yarn quality:authorization`                                  | AST verification of RPC authorization invariants I1 to I7 (`409` routed/registry methods, `8` operator methods)                                                         |
| Method matrix and docs    | `yarn quality:method-matrix`, `yarn quality:gateway-api-docs` | Protocol registry, handler dispatch, and generated gateway docs parity                                                                                                  |
| Cached panel reads        | `yarn quality:cached-panel-reads`                             | ADR-071 shared client-cache read discipline (`0` violations across `1,514` files and `104` registered methods)                                                          |
| Changelog hygiene         | `yarn quality:changelogs:pr`                                  | Conventional commits and per-workspace `.changes/<branch>.md` release-note fragments                                                                                    |

### Locked baseline snapshot

All baseline-backed checks pass `--strict-stale` with zero stale or unpruned shrunk entries:

| Check                                   | Baseline file                                           | Locked count                                                                                                                                                         |
| --------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-app clones                        | `scripts/quality/cross-app-clones-baseline.json`        | `0` blocks across `0` pairs (`737` Companion vs `768` Command Center files)                                                                                          |
| Layer boundaries                        | `scripts/quality/layer-boundaries-baseline.json`        | `0` violations across `1,298` files (`0` protocol violations)                                                                                                        |
| Orphan probes                           | None (fail-closed guard)                                | `0` orphan probes (`57` probes verified referenced)                                                                                                                  |
| Large files (`> 500` code / `> 1k` doc) | `scripts/quality/large-files-baseline.json`             | `628` frozen files (`26` non-test code files `> 2,000` LOC: `18` runtime `src/`, `5` scripts, `2` UI dev fixtures, `1` live eval; plus `3` JSON files `> 2,000` LOC) |
| Function complexity                     | `scripts/quality/function-complexity-baseline.json`     | `1,242` frozen functions across `3,810` files / `26` roots                                                                                                           |
| Swallowed exceptions                    | `scripts/quality/swallowed-exceptions-baseline.json`    | `332` occurrences across `189` file/kind entries / `26` roots                                                                                                        |
| Type escapes                            | `apps/command-center/scripts/type-escape-baseline.json` | `85` occurrences across `54` entries / `26` roots                                                                                                                    |
| ESLint                                  | `scripts/quality/eslint-baseline.json`                  | `157` issues across `147` entries                                                                                                                                    |
| Docs hygiene                            | `scripts/quality/docs-hygiene-baseline.json`            | `1` frozen legacy media (`docs/examples/assets/work-graph-epic-demo.png`), `0` `> 200 KB` JSON                                                                       |

### Command Center cold-start bundle budget

`yarn quality:bundle-budget` (`scripts/quality/check-bundle-budget.mjs`) inspects the Vite manifest and `index.html` entry graph in `apps/command-center/ui/dist` against `scripts/quality/bundle-budget.json`:

- **Measured cold-start graph (11 chunks):** `744.08 kB` raw (`744,081` B) / `236.35 kB` gzip (`236,349` B), measured on `main` at `3663ad9691`. The largest are `assets/protocol-cache-*.js` (`250.54 kB` raw / `78.86 kB` gzip), `assets/start-*.js` (`193.36 kB` raw / `56.04 kB` gzip) and `assets/run-title-*.js` (`150.61 kB` raw / `48.69 kB` gzip). The Fleet view loads on demand.
- **Blocking ceilings:** Total cold-start `<= 780.00 kB` raw / `<= 248.00 kB` gzip, about 5% above the measured size; max single cold-start chunk `<= 420.00 kB` raw / `<= 135.00 kB` gzip, which leaves room for Rollup to merge `run-title` into `protocol-cache`.
- **Forbidden eager vendors (0 allowed):** `monaco`, `mermaid`, `xterm`, `diff2html`, `shiki`, `qrcode`, plus eager content signatures (`MonacoEnvironment`, `mermaidAPI`, `xterm-rows`, `d2h-wrapper`, `DOMPurify`). Heavy editors, diagram renderers, terminals, and diff viewers must stay lazily loaded.

### GitHub Actions workflows

- **`.github/workflows/farmslot-quality.yml`.** Dependency-planned PR checks (`scripts/quality/pr-ci-plan.mjs` and `pr-ci-run.mjs`) with mandatory check and test receipt verification.
- **`.github/workflows/farmslot-full-quality.yml`.** Complete `main` and `merge_group` matrix across all suites, Node 24 CLI transport verification, and macOS desktop boundary and installer tests.
- **`.github/workflows/repository-hygiene.yml`.** Conventional PR title and commit checks plus workspace changelog fragment guards.
- **`.github/workflows/docs-quality.yml` and `docs-site.yml`.** Documentation build and publication checks.
- **`.github/workflows/farmslot-nightly-parity.yml` and `loc-history.yml`.** Nightly parity and framework LOC tracking.

### Local pre-PR workflow

```bash
yarn install --immutable
yarn --cwd apps/command-center hooks:install   # installs repo-wide pre-commit quality hook
yarn ci:local                                  # runs dependency-affected checks for your branch
yarn quality                                   # full aggregate local quality gate
```

`yarn quality`, `yarn ci:local`, `yarn typecheck` and multi-file `run-tsx-tests.mjs` runs share one slot per four cores (at least two) across every checkout on a machine. A queued command prints the holder's PID and command, and the slot frees when that process ends. `FARMSLOT_HEAVY_SLOTS` changes the limit (`0` turns it off); CI ignores it.

## Layer 2: Independent cross-model review and living recipes

Static checks prove structural invariants. Runtime behavior and design quality rely on two additional checks:

1. **Independent cross-model review.** Non-trivial PRs get an independent review from a different model family against the exact commit SHA before merge.
2. **Executable validation recipes and CDP verification.** Runtime changes are verified against real endpoints (gateway RPC, CLI, browser CDP, or Companion) using Recipe Protocol v1 contracts rather than mocked unit tests alone.

## Zero-slop engineering rules

- **Zero new type escapes.** Do not add `any`, `as any`, `as unknown`, `@ts-ignore`, or broad ESLint disables in production code. Narrow untyped bags with explicit readers at the boundary.
- **Zero swallowed exceptions.** Never write empty `catch {}` blocks or bare `.catch(() => {})`. Recover only from expected errors with a short comment explaining why recovery is safe; let unexpected failures propagate.
- **Strict HTML sanitization (`SafeHtml`).** Never import `unsafeHTML` directly in UI components or assign hand-assembled strings to `.innerHTML`. Route `unsafeHTML` rendering through `apps/command-center/ui/src/utils/safe-html.ts` (`sanitizeHtml` / `renderSafeHtml`), and keep any Lit `.innerHTML` markdown binding strictly on DOMPurify-sanitized `renderChatMarkdown()` output.
- **No plaintext credential cookies.** Never write plaintext passwords to `document.cookie`. Person sessions (`fsa_*`) authenticate HTTP and media requests with `Authorization` headers and short-lived signed grants; gateway-served static UI enforces CSP, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`.
- **Keep generated evidence out of Git.** Transient validation dumps, ad-hoc probe JSONs, and PR screenshots belong in CI artifacts or PR descriptions, not tracked directories.

## Tightening legacy baselines

Every baseline file freezes legacy debt at its current count or size so it can only shrink. When a change reduces a legacy file, removes a complex function, or fixes an exception/lint entry, update the baseline and verify with `--strict-stale`:

```bash
node scripts/quality/check-large-files.mjs --update-baseline
node scripts/quality/check-function-complexity.mjs --write-baseline
node scripts/quality/check-swallowed-exceptions.mjs --update-baseline
node scripts/quality/check-layer-boundaries.mjs --write-baseline
node scripts/quality/check-cross-app-clones.mjs --write-baseline
node apps/command-center/scripts/check-type-escape-ratchet.mjs --write-baseline > apps/command-center/scripts/type-escape-baseline.json
node scripts/quality/check-eslint-ratchet.mjs --write-baseline > scripts/quality/eslint-baseline.json
```

For Command Center UI conventions (URL state, light-DOM styling, and layout-stability rules), see [`apps/command-center/CODE_QUALITY.md`](apps/command-center/CODE_QUALITY.md).
