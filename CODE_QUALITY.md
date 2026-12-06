# Farmslot Code Quality Standard

Farmslot uses a **2-Layer Deterministic Quality Architecture** to keep the monorepo fast, safe, and free of regressions across packages, services, and operator apps.

## Layer 1 — Deterministic Static & Runtime Gates

Every pull request and `main` push is guarded by automated, fail-closed checks:

| Gate                      | Command                                                       | Enforces                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Formatting                | `yarn format:check`                                           | Repo-wide Prettier formatting                                                                                                                                        |
| ESLint ratchet            | `yarn lint`                                                   | Root `eslint.config.mjs` with `--strict-stale` baseline enforcement                                                                                                  |
| Type-escape ratchet       | `yarn lint:type-escapes`                                      | Zero new production `any`, `as any`, `as unknown` across all 26 workspace roots (89 frozen legacy)                                                                   |
| Typechecking              | `yarn typecheck`                                              | Command Center (gateway + UI) and Companion TypeScript checks                                                                                                        |
| Workspace structure       | `yarn quality:structure`                                      | Package/service README, script, and path consistency                                                                                                                 |
| Import-boundary DAG       | `yarn quality:imports`                                        | Strict `packages/*` → `services/*` / `apps/*` dependency boundary                                                                                                    |
| Layer-boundary ratchet    | `yarn quality:boundaries`                                     | AST guards: gateway domain↔methods, Companion routes↔AsyncStorage, CC components↔`localStorage`/`location.hash =`, pure `packages/protocol` (110 frozen, 0 protocol) |
| Large-file ratchet        | `yarn quality:large-files`                                    | Blocking file-size ratchet: `<= 500 LOC` production code, `<= 1,000 LOC` docs/data (664 frozen legacy, 0 new/grown)                                                  |
| Function-complexity gate  | `yarn quality:complexity`                                     | Blocking TS AST ratchet across 26 roots: `<= 120 LOC` and `<= 25` cyclomatic complexity (1,369 frozen legacy across 3,238 files)                                     |
| Cross-app clone gate      | `yarn quality:clones`                                         | Blocking AST-tokenized clone detector (`>= 25` normalized lines) between Companion and Command Center UI (11 frozen blocks across 10 pairs)                          |
| Swallowed-exception gate  | `yarn quality:swallowed-exceptions`                           | Blocking AST ratchet forbidding new bare `.catch(() => {})` / empty `catch {}` across 26 roots (361 frozen legacy)                                                   |
| Docs & repo hygiene       | `yarn quality:docs-hygiene`                                   | Blocks tracked `.omc`/`.omx`/`*.tmp` scratch files, new docs media outside `docs/assets/`, and `>200KB` docs JSON (1 frozen media)                                   |
| Authorization conformance | `yarn quality:authorization`                                  | AST verification of RPC authorization invariants I1–I7                                                                                                               |
| Method matrix & API docs  | `yarn quality:method-matrix`, `yarn quality:gateway-api-docs` | Protocol registry, handler dispatch, and generated gateway docs parity                                                                                               |
| Cached panel reads        | `yarn quality:cached-panel-reads`                             | ADR-071 shared client-cache read discipline                                                                                                                          |
| Changelog hygiene         | `yarn quality:changelogs:pr`                                  | Conventional commits and per-workspace `.changes/<branch>.md` release-note fragments                                                                                 |

### GitHub Actions Workflows

- **`.github/workflows/farmslot-quality.yml`** — Dependency-planned PR checks (`scripts/quality/pr-ci-plan.mjs` + `pr-ci-run.mjs`) with mandatory check/test receipt verification.
- **`.github/workflows/farmslot-full-quality.yml`** — Complete `main` and `merge_group` matrix across all suites, Node 24 CLI transport verification, and macOS desktop boundary/installer tests.
- **`.github/workflows/repository-hygiene.yml`** — Conventional PR title/commit checks and workspace changelog fragment guards.
- **`.github/workflows/docs-quality.yml`** / **`docs-site.yml`** — Documentation build and publication gates.
- **`.github/workflows/farmslot-nightly-parity.yml`** / **`loc-history.yml`** — Nightly parity and framework LOC tracking.

### Local Pre-PR Workflow

```bash
yarn install --immutable
yarn hooks:install       # installs repo-wide pre-commit quality hook
yarn ci:local            # runs dependency-affected checks for your branch
yarn quality             # full aggregate local quality gate
```

## Layer 2 — Independent Cross-Model Review & Living Recipes

Static checks prove structural invariants; behavior and design quality are enforced through two additional mechanisms:

1. **Independent Cross-Model Review:** Non-trivial PRs undergo independent review across distinct model families against the exact commit SHA before merge.
2. **Executable Validation Recipes & CDP Verification:** Runtime changes are validated against real endpoints (gateway RPC, CLI, browser CDP, or Companion) using Recipe Protocol v1 contracts rather than mocked unit tests alone.

## Zero-Slop Engineering Rules

- **Zero new type escapes:** Do not add `any`, `as any`, `as unknown`, `@ts-ignore`, or broad ESLint disables in production code. Narrow untyped bags with explicit readers near the boundary.
- **Zero swallowed exceptions:** Never write empty `catch {}` blocks or bare `.catch(() => {})`. Recover only from expected errors with an explicit comment explaining why recovery is safe; otherwise let failures propagate.
- **Strict HTML sanitization (`SafeHtml`):** Never import `unsafeHTML` directly in UI components or assign hand-assembled strings to `.innerHTML`. Route `unsafeHTML` rendering through `apps/command-center/ui/src/utils/safe-html.ts` (`sanitizeHtml` / `renderSafeHtml`), and ensure any Lit `.innerHTML` markdown binding receives DOMPurify-sanitized output (`renderChatMarkdown`).
- **No plaintext credential cookies:** Plaintext passwords are never written to `document.cookie`. Person sessions (`fsa_*`) authenticate HTTP and media requests via `Authorization` headers and short-lived signed grants; gateway-served static UI enforces baseline CSP, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`.
- **Keep generated evidence out of Git:** Transient validation dumps, probe JSONs, and PR screenshots belong in CI artifacts or PR descriptions, not tracked directories.

## Ratcheting Down Legacy Debt

All Layer 1 baseline ratchets (`large-files`, `type-escape`, `swallowed-exceptions`, `docs-hygiene`, `layer-boundaries`, `function-complexity`, `cross-app-clones`) freeze existing debt at exact counts/sizes so it can **only shrink**. When touching a legacy oversized/complex file or removing a legacy boundary/clone violation, extract focused owner modules and tighten the baseline with `--write-baseline` (or `--update-baseline` for Phase 1 scripts) and verify with `--strict-stale`.

For Command Center-specific UI conventions (URL state, light-DOM styling, and layout-stability rules), see [`apps/command-center/CODE_QUALITY.md`](apps/command-center/CODE_QUALITY.md).
