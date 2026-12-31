# Changelog

## Unreleased

- Make `dev` runs created from a lead session interactive (`default_lead_run_mode`). Backlog and scheduled runs stay autonomous; pass `--mode autonomous` for the old behavior.

- Add the opt-in `sandbox-auth` prepare profile for proofs that need a signed-in principal, such as the native session launcher. `sandbox-dev.sh start --auth` serves an activated gateway on loopback from its own home, and `validate-recipe.sh` signs the recipe browser in from that home, so no token is handed to a worker. The authenticated sandbox keeps its own runs and other state, so a proof cannot change the operator's. `sandbox` now passes `--solo`; a command without either flag keeps the slot's mode. A start checks each credential and repairs only a missing or stale one. **Migration:** a sandbox whose store is activated no longer binds to the LAN by itself. For Companion on a physical device, put `GATEWAY_HOST=0.0.0.0` in the sandbox's `.env.ports` and restart it.

- Run slot sandboxes without file watchers. `sandbox-dev.sh start` boots gateway and node with their `start` scripts and serves a built Command Center through `vite preview`; `sandbox-dev.sh restart` picks up code edits, and the dev, fix-bug, dev-interactive and review-fix templates say to call it after editing gateway, node or UI code when a recipe or visual proof uses the prepared sandbox. `FARMSLOT_DEV_WATCH=1` opts back into `tsx watch` and the Vite dev server. `start` reuses a healthy stack only when it was launched for the requested mode from the checkout's current HEAD and uncommitted changes, so proofs never run against code the stack did not load. `restart` keeps the stack's mode, the templates call the launcher in the slot's node-support bundle, and no command signals a slot-port process that does not descend from the stack it recorded (pid plus start time); `start` and `restart` report it as a port conflict, even before reusing a warm stack. Warm reuse also needs a listener the stack positively owns on each healthy port, the recorded start time ignores the caller's locale and time zone, a fresh launch is recorded ready only when the listeners answering both ports descend from it. Before upgrading, drain any stack recorded before start times were kept: it is never signaled, and `stop` fails and keeps its record while it still holds a slot port. Readiness rechecks the gateway after the UI answers, and readiness probes are time-bounded and never hold the lifecycle lock. One start, restart or stop runs per slot at a time, under a kernel lock released when the command exits.

- Review before validating. The dev checklist runs self-review and the `fs-review-pr` domain review (a `mark sub` child that writes `artifacts/review.md`) before `ci:local` and recipe proof, and its artifact-contract step runs the pinned `artifact-check --contract` after the description and learnings exist. `review.md` runs structured validation, test-mutation, antipattern, domain and evidence steps. `review-fix.md` commits without pushing, merges `origin/main` before `ci:local`, and re-runs the recipe only when exercised behavior changed. Managed review defaults to a cold Codex `gpt-6.2-sol` review at high effort.

- Reach the observability and Level-2 debrief baseline: `project.json` declares `monitoring`, `auto_recovery`, `evidence_prefilter` and `debrief` (`templates/debrief.md`, `ask_on_clean: true`). Add a project `templates/worker/ci-fix.md` (reproduce first, minimal fix, FSR hygiene rules) and the `templates/debrief.md` prompt for checklist friction, tool-call churn, flakes and template improvement candidates.

- Declare the FSR review rule pack at level 2 on the static review (`static_review.rule_pack`). The review validates `runtime/review-pack.json` from the farm installation, freezes it with its digest in the handoff, and refuses a missing or invalid pack. Reviewed branches are not involved.

- Generate the FSR rules as a review rule pack (ADR-0073 Amendment 1). `fixtures/runtime/review-pack.json` is generated from `review-quality.md` by `scripts/review-pack.mjs`, with one family per FSR rule, anchored by `<a id="fsr-nn"></a>`, and its recorded failure as the cause. A project-hook test keeps the pack in sync. The static review declares it through `static_review.rule_pack` (see below), because these rules come from the farm installation, not from the reviewed checkout.

- Select the sole QA profile automatically.

- Use the resolved publication base for PR follow-up and branch-update rebases.

- Bind configured recipe runs to their task and use shared recipe proof instructions with fresh retained direct-replay attempts.

- Use engine-derived attempt evidence and gateway publication; remove project evidence sync and direct PR uploads.
- Default all new run and reviewer model settings to Opus.
