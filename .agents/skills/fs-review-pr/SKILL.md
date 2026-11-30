---
name: fs-review-pr
description: Farmslot domain review for a diff — durable-state crash windows, identity and trust boundaries, blast radius across hosts and filesystems, and test and PR-description honesty. Registered as a `mark sub` child by the farmslot-farm dev self-review and review checklists.
---

# FS Review PR — Farmslot domain review

The failure classes that cost Farmslot runs the most review rounds (MANUAL-000221 to MANUAL-000224),
as checks with a table each. Generic antipatterns live in the runtime `review-quality.md`; this
skill is the domain layer on top of it.

## Rules

- A checklist registers this file as a child unit:
  `<task>/mark sub start <id> --step N --from .agents/skills/fs-review-pr/SKILL.md`. Tick rows
  with `<task>/mark sub <id> <rows>` and finish with `<task>/mark sub <id> complete --report <file>`.
- Write each table into the report the registering step names (`artifacts/review.md` for a
  worker self-review, the lane feedback file for a reviewer). A section the diff does not touch
  gets one line: `N/A — <why>`. A row is done when its table is written.
- Findings carry `file:line` and a severity: BLOCKER (wrong result, data loss, unmet AC),
  SHOULD-FIX, NIT.
- Self-review may run targeted checks. A static reviewer reads source, the diff and recorded
  evidence only; it never runs tests, recipes or scripts, and marks what it cannot verify as
  unverified.

## Scope

- [ ] **1. Map the diff to sections** — list every changed file (`git diff --name-only <base>...HEAD`)
      and the sections below it triggers. Durable state: `run-bundle`, `runs/store`, `storage-*`,
      journals, pairing or marker files, anything one process writes and another reads. Identity:
      owners, journals, pricing, run/slot/session ids. Blast radius: always. Tests: always.

## Durable-state, crash-window & TOCTOU

- [ ] **2. Table every durable effect** — one row per write, rename, delete, marker or lock the diff
      adds or moves: `| Effect | file:line | Crash before | Crash after | Blank/foreign volume | Lock scope | Concurrent reader sees |`.
- [ ] **3. Check each row** — crash-before leaves the old state readable; crash-after converges on
      restart (replay is idempotent, no orphan marker or half-moved bundle); a rename stays on one
      volume (temp file in the target directory); a blank or foreign volume (unmounted `/Volumes`
      disk, another farm's store) is refused, never initialized; the lock covers check and act, so
      there is no TOCTOU window between an `existsSync` and the write; a concurrent reader never
      sees a partial file or a marker without its payload.
- [ ] **3b. Error classification & recovery boundaries** — when the diff classifies, wraps, retries
      or recovers from errors, write `| Error / wrapper | Confirmed non-admission vs uncertain | Subclass / .cause trap | Cleanup runs before fallback? | Untouched state preserved? |`.
      Check subclass ordering (for example, `NodeExecUnconfirmedError` subclasses
      `NodeTransportUnavailableError` so unconfirmed mutations must be excluded before catching the
      base class), authoritative wrappers (`ReviewerExitedError`, `NativeReviewResumeFailure`) so
      `.cause` traversal never overrides a confirmed stop or skips `cancelNativeWorkerContext`
      before a cold fallback, explicit pre-admission provenance (`admitted: false`) instead of
      inferring non-write from `not-connected`, and preserving untouched retained sessions
      (`warmSessions`) on pre-claim recoverable errors so normal replay still works.

## Identity & trust boundaries

- [ ] **4. Authoritative lookups** — `| Value | Source of truth | Read from | Match? |` for every owner,
      journal, pricing, run, slot or session identity the diff reads. It comes from the
      authoritative store or journal, not a cache, filename, env var, pane text or caller-supplied
      field.
- [ ] **4b. Auth exchange & rollback symmetry** — when the diff mints, verifies, refreshes or
      persists credentials or device sessions, write
      `| Caller | Endpoint binding | Commit callback | Write-failure revoke / rollback | Rate-limit scope |`
      covering every client surface (CLI, Command Center UI, Companion Settings, Companion Manual
      Setup). A stored session or refresh token must be bound to its verified issuing endpoint
      (never sent to an unverified fallback URL), every caller must forward its commit/save hook so
      post-write readback failures do not revoke committed sessions while write failures do revoke
      uncommitted ones, and non-credential discovery prompts (such as `PRINCIPAL_REQUIRED`) must
      not burn shared IP failure budgets.
- [ ] **5. No shortcuts added under review pressure** — no speculative caching, memoized finality
      (`settled`, `complete`, `owned`) or early return added to answer a finding. A cache names its
      invalidation owner, and a stale or missing read fails closed.
- [ ] **6. Fixtures match the contract** — no `as unknown as` or other double assertion, `any` cast
      or partial fixture that hides a mismatch between the test's shape and the production
      contract. Build typed fixtures or validate at runtime.

## Blast radius, sibling sites & cross-host/FS edges

- [ ] **7. Every reader and writer** — `| Changed key/file/cache/field/event/RPC | Readers | Writers | Schema/docs | Tests | Verified |`
      from `git grep`, not memory. A counter, cache or schema field with a second consumer the
      diff did not update is a BLOCKER. Include `scripts/validation/` proofs whenever CLI/auth
      error messages or startup contracts change.
- [ ] **8. Sibling sites** — if one site had the bug, list every site with the same pattern and fix
      or justify each one in the same pass before pushing for re-review (do not fix one caller or
      RPC method per review round).
- [ ] **9. Filesystem and host edges** — symlinks: `lstatSync` where a link must not be followed,
      `existsSync`/`statSync` follow it; paths outside `/Volumes` (home directory, `/tmp`, network
      mounts, Linux nodes); remote node paths versus gateway-local paths (code that runs on the
      node never resolves a gateway-local path, and the reverse); case-insensitive APFS.

## Test & PR-description honesty

- [ ] **10. Default-suite coverage** — the changed package's default suite has `.test.ts` (or
      `.test.mjs`) unit or integration coverage for the change. An opt-in `.rpc.live.ts` or
      `.live.mts` script alone is not coverage. Recipes must pass `recipe validate` without
      redacted parameter names (pass non-secret fixture references and read secrets at execution
      time), prove a new session or state on reruns rather than passing on a stale prior login, and
      wait with a bounded deadline for post-relaunch bridge/auth readiness before probing.
- [ ] **11. Fails with the fix reverted** — for each fix, its test fails when the production hunk is
      reverted. Self-review: revert the hunk, run only that file
      (`node scripts/quality/run-tsx-tests.mjs --cwd <package> --tsconfig tsconfig.json <file>`),
      watch it fail, restore. Static review: answer from the diff, or mark it unverified.
- [ ] **12. Claims match evidence** — every claim in `artifacts/pr-description.md` (root cause,
      numbers, "tested", "no behavior change") points at retained evidence: a deterministic
      receipt, the selected recipe attempt or a log. An unbacked claim is a finding. Before the
      description exists, check the commit messages and report, and re-check the description
      when it is written.

## Report

- [ ] **13. Write the findings** — append `## Domain review` with the tables above and a findings list
      to the report. A self-review fixes every BLOCKER before completing this unit; a reviewer
      returns `ISSUES` for one.
