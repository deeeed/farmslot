# Farmslot Code Quality Standard

Farmslot uses a **2-Layer Deterministic Quality Architecture** to keep the monorepo fast, safe, and free of regressions across packages, services, and operator apps.

## Layer 1 — Deterministic Static & Runtime Gates

Every pull request and `main` push is guarded by automated, fail-closed checks:

| Gate                      | Command                                                       | Enforces                                                                             |
| ------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Formatting                | `yarn format:check`                                           | Repo-wide Prettier formatting                                                        |
| ESLint ratchet            | `yarn lint`                                                   | Root `eslint.config.mjs` with `--strict-stale` baseline enforcement                  |
| Type-escape ratchet       | `yarn lint:type-escapes`                                      | Zero new production `any`, `as any`, `as unknown`, or stale baseline entries         |
| Typechecking              | `yarn typecheck`                                              | Command Center (gateway + UI) and Companion TypeScript checks                        |
| Workspace structure       | `yarn quality:structure`                                      | Package/service README, script, and path consistency                                 |
| Import-boundary DAG       | `yarn quality:imports`                                        | Strict `packages/*` → `services/*` / `apps/*` dependency boundary                    |
| Authorization conformance | `yarn quality:authorization`                                  | AST verification of RPC authorization invariants I1–I7                               |
| Method matrix & API docs  | `yarn quality:method-matrix`, `yarn quality:gateway-api-docs` | Protocol registry, handler dispatch, and generated gateway docs parity               |
| Cached panel reads        | `yarn quality:cached-panel-reads`                             | ADR-071 shared client-cache read discipline                                          |
| Repository hygiene        | `yarn quality:changelogs:pr`                                  | Conventional commits and per-workspace `.changes/<branch>.md` release-note fragments |
| Large-file visibility     | `yarn quality:large-files`                                    | Non-blocking refactor warning for tracked source/docs files over 1,000 LOC           |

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

## Current Large-File Debt (Honest Snapshot)

`yarn quality:large-files` currently flags tracked source/docs files over 1,000 LOC across `services/gateway`, `apps/command-center/ui`, `apps/companion`, `packages/protocol`, and test suites (non-blocking warning). The rule for ongoing work is straightforward: **do not grow mega-files — extract focused, tested owner modules whenever touching a large file**, and prune ratchet baselines with `--write-baseline` whenever legacy debt is removed.

For Command Center-specific UI conventions (URL state, light-DOM styling, and layout-stability rules), see [`apps/command-center/CODE_QUALITY.md`](apps/command-center/CODE_QUALITY.md).
