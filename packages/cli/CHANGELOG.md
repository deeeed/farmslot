# Changelog

All notable changes to `@farmslot/cli` are tracked here.

## Unreleased

- Forward `request.task.domain` through `hostedTaskRecipeHostOptions` and `projectRecipeHostOptions` during `internal.task-init` so domain-scoped `recipe.libraries[]` entries are skipped cleanly for non-matching task domains.
- `farmslot task mark <dir> N --skip "<reason>"` is accepted. The engine's checklist-order refusal tells the worker to skip an `[OPTIONAL: <when>]` step with exactly that command, and the task directory's `./mark` wrapper routes through this CLI, which had no `--skip` and answered `unknown option --skip (Did you mean --step?)`. A live run only continued because the worker bypassed the wrapper and called the agent-runtime script directly.
- Node task initialization no longer refuses an unattended run. `unattendedCompletion` is stamped per run by the gateway from the trial's `review: false`, so it can never appear in a node's configured contract; comparing it as terminal policy refused every such run at prepare with `TASK_INIT_POLICY_CHANGED` (run b7acd46b, a real fix-bug/core run on a normal slot). It is treated as the run projection it is, and carried into the written contract so the worker still ends an unattended run with its refusal instead of printing advice no operator reads.
- `farmslot slot release --skip-artifacts` is removed: a slot release no longer copies artifacts, so there is nothing to skip (F313).
- Farm commands wait out a gateway reload instead of failing at once. When the gateway refuses the connection, drops the upgrade or answers it with 503 before the socket opens, a `farmslot` command reconnects for up to 90 s (`FARMSLOT_GATEWAY_RECONNECT_MS`; `0` fails at once). A failure after the socket opened is never retried. A `GatewayClient` built without `reconnectWindowMs`, as probes and scripts build it, still fails at once.
- `farmslot dispatch preview` prints the criteria a pr-complete run inherits from its parent run, and that criteria given with the run are not used.
- `farmslot run create` and `farmslot dispatch preview` take `--no-pipeline-review`: an artifact-only dev or fix-bug run with no pipeline review. The preview prints `Review: off (artifact-only run)`. The flag is refused on a backlog dispatch, which would drop it.
- `farmslot slot refresh [slot] --recover` resumes a held slot's failed workspace recovery through the fenced `slot.refresh` path, sending the slot's current workspace identity from `fleet.status`. It refuses when the slot has no workspace identity.

- `farmslot run gate <runId> --action attest-before-attempt --recipe-run <id> --reason <text>` attests a recipe attempt from the same run as before-only evidence at a publish gate (ADR-062 Amendment 21).

- `farmslot task repin <task-dir>` lets an operator repin a task whose own branch changed its recipe provider, so the harness can run the new actions without a fresh task. It refuses before any change when the selection changed or the provider did not (ADR-068 Amendment 8).

- Remove the retired PR-completion visual-review capability from hosted task contracts.

- Use in-memory CLI transforms so a large shared disk cache does not consume hosted task initialization budgets.

- Preserve gateway-authored acceptance version and claim-review support during hosted task initialization while still checking the node's configured terminal policy.

- Treat slots without declared fixtures as current in fleet summaries.

- Require explicit --attest-evidence consent when accepting review findings together with evidence-policy gaps.

- `farmslot run gate --action request-review` continues the runner's latest available review WARM and refuses an unavailable retained session unless `--review-mode cold` is given. Review history shows the reason and compared ranges for earlier delta-scoped fallbacks.
- `farmslot run gate <runId> --action approve-publish-unresolved --reason <text>` accepts a gate's open review findings and publishes; `run gate` lists those findings. A missing `--reason` is refused before the request.
- `farmslot run extend-review-budget` prints the reviewer attempts that ended without a verdict next to the review rounds once there is one.

- `farmslot run gate --action pick --slot <id>` binds the chosen slot on a slot-picker decision. On a slot picker, `pick` without `--slot` is now refused with the candidate slots. Before, the request reached the gateway, which failed the run with "No slot selected".

- `farmslot recipe run --list`, `run <name> --describe` and `run <recipe> [key=value…] --plan`, and `farmslot recipe actions`, `actions <query>` and `actions --action <name>`, read recipe libraries without a project when given `--project-root <dir>`, the standalone core mode, with `--library-source name=path` and `--platform`. They print the recipe discovery envelopes. `--describe` and `--action` include a node and a recipe that wraps it, and the commands they suggest use this CLI's syntax. This replaces the removed `farmslot-recipe` executable.
- `farmslot run list` clamps a long status, such as a blocked run's `Blocked: <reason>`, to 40 characters and widens the status column to fit, so blocked rows no longer break the table. `run for-slot` still prints the full label.
- Standalone `farmslot recipe run` runs a library recipe by ref, platform alias or `<library>.<ref>` id, as well as a recipe file. The recipe keeps its library's trust, and `summary.json` records the selection (`recipeSelection`) and each library's digest.

- `farmslot run gate` prints a refused completion's message when it lists no prerequisites, such as a publish package that could not be built.
- `farmslot run gate` shows a held run's result decision first (reason, findings or refused prerequisite, delivered head or report, and each action's availability), lists its output review as evidence only, picks the result decision when no `--decision` is given, and sends `--reason` with `accept-result` (ADR-065 Amendment 7).
- Gateway sockets use the `ws` client on every Node version instead of the runtime's WebSocket. A socket that fails says why, for example `Connection failed — is the gateway running? (connect ECONNREFUSED 127.0.0.1:7801)` or `(Unexpected server response: 503)`, with one entry per address tried. Before, the CLI printed the bare message on every Node version, so a gateway restart looked like a Node 24 incompatibility. One-shot calls now apply `--timeout` while the socket opens.

- `review checklist` prints one "Domain patterns" heading and points setup step 2 at the domain's antipatterns file. `review domain` names its source on stderr. An owned-paths file with an empty domain is refused. `recipe logs` words its refusals generically and returns `--events`, undetected-adapter and unknown-adapter errors as usage envelopes. Doctor's recorder failure line includes the recorder detail.

- `farmslot update` keeps a project's `learnings/` when it re-copies a changed pack, as it keeps `tasks/`. Every other file the re-copy replaces or removes (a local edit, a hand-written note) is first copied to `farmslot/.pack-sync-backups/<project>/<stamp>/`, and update prints the count.
- Run `recipe artifacts`, `recipe artifacts validate` and doctor live-evidence checks through the shared recipe-cli harness exports, with unchanged output and refusals.
- `roadmap request-promotion` writes its decision under `FARMSLOT_PROJECTS_DIR` when set, where the gateway's decision scan looks.

- `farmslot uninstall` keeps or backs up the gateway's real run history: the run records and project task folders inside the farmslot clone move under `<workspace>/runs/uninstalled-<time>/` before the clone is removed. Before, keep and backup applied only to `<workspace>/runs`, which the gateway never writes, so run history was always deleted. `--purge --keep-history` keeps `<workspace>/runs`, and a failed move or backup leaves the history and the whole install (clone, `state.json`, PATH link) in place for a re-run.

- `farmslot update` and `project add` keep a project's gateway run task folders (`projects/<project>/tasks`) when they re-sync its pack. Before, a changed pack deleted every retained task input and evidence file unless the pack's git ignored `tasks/`.

- Initialize hosted tasks on the selected node through its immutable CLI, preserving authored task data and refusing relocated receipts or tooling overrides. A template source whose root the node lacks refuses with the source and its environment variable. Only a native slot's device platform (`ios`, `android`) still selects the provider family; other slot kinds use the pack's adapter.

- Allow person confirm-visual without --reason while keeping it mandatory for issues and delegated judgments.

- Use the gateway’s reachable pairing addresses and render the pairing QR on stderr in JSON mode.

- Start the Gateway with its own source mappings so publication checks resolve current workspace dependencies after a clean install.

- Use refresh-only person-device profiles for login, startup and activation; renew access silently, confirm sign-out and hand browsers one-use invitations while preserving service credentials.

- Render authored task Markdown with selected recipe evidence and public-safe provenance, preserving explicit output selection and refusing missing prose, invalid packages or evidence overwrites. Artifact inspection honors the retained selected attempt.

- Add canonical task, review and recipe quality commands with strict grammar, project helper composition and declared project quality guidance in help. Keep static-task help provider-free. Refuse missing task projects selected by flags, runtime bindings or slots before creating an unbound task.

- Add runs bundle retain for captured reports and evidence; portable export reads retained snapshots and import retains them in the target store.
- Provision node credentials through --secret-file; remove the checkout auth-env writer.
- Show validated operator waits in run listings and slot-bound run inspection.

- Reject release-version and calendar-date slot repo paths in doctor diagnostics without preventing slot teardown.
- Show available QA profiles and the --qa-profile recovery flag when a multi-profile farm needs a choice.
- Add graph attach-run for verified unpublished retained work, without dispatching another run.
- Add explicit retired principal-id replacement to principal create for approved identity cutovers.
- Add run extend-review-budget for scoped additional native review rounds.

- Use explicit local credentials for startup and gateway profiles for authentication; retire unused principals through guarded online or offline commands.
- Let live conformance use the shared recording mode and opt-out reason, and report missing HUD observations as warnings while retaining required captures and cleanup proof.
- Add --judgment-kind to retained visual-review gate actions.

- Add `run adopt-published-pr` for linking a reviewed human publication without republishing.

- Record confirmed or rejected visual claims through authenticated human gate actions.

- Add run gate mark-untestable for one selected claim through the verified gateway operation.
- Add graph retry with a required reason to revise a stopped plan without replacing its recorded work.

- Accept a required written reason for the human evidence-attested publish gate action.
- Show the resolved recipe provider's package version and Git identity in project doctor diagnostics.
- Add sources status, sync, pin and unpin with explicit scopes and preserved operation packets for uncertain retries.

- Carry exact source receipts into project recipe execution.
- Read a forced native session transcript without requiring a private slot pool in the installed CLI.

- Use the configured project registry for recipe commands and conformance when `--projects-dir` is omitted.

- Show roadmap delivery status and filter lists by delivered or undelivered outcomes.

- Forward the declared recording opt-out reason through checkout recipe commands.

- Validate retained recipe claims, invocations and video timelines through the shared evidence SDK; legacy media remains explicitly untimed.

- Pass the resolved task directory to project scripted commands so they can retain run-bound QA evidence.

- Use pack-declared default recipe checks and preserve explicit raw versus compact log selection.

- Run declared scripted commands from ordinary product checkouts using verified project support and the installed CLI; retain checkout-local scenario execution.

- Use shared protocol outcomes for artifact validation; retain partial-run warnings without certifying partial results as live proof.

- Run project lifecycle commands through the declared provider and inspect retained recipe evidence with journal-backed status. Logs preserve application-source selection and `--full` raw follow. Recipe commands and conformance use the explicitly selected Farmslot root's registry before an inherited workspace, keeping project and pool resolution together.
- Show gateway prerequisite reasons when listing run gates.

- Expose WARM/COLD review mode and ordered review selections through the shared request contract; preserve model, effort and retained lineage across run, dispatch and gate review requests.

- Run the public CLI in its invoking process so signals sent to its PID reach recipe cancellation and teardown. Preserve checkout TypeScript mappings and the scripted-runner entry.

- Reject project packs with private home paths or fixed machine references before project add or update. Validation, registration and update migrations use the same configured pool file. Project copies preserve relative links, and unchanged add/update repairs only recognized links converted by older copies.
- Add checkout-local `doctor --conformance` with authorized provider loading, read-only policy preflight and a report bound to source and selected runtime configuration. Validate recipe declarations when registering packs. Require `--conformance` for project/recipe options and `--recipe` when supplying parameters. `recipe actions`, `call` and `run` resolve that same provider and ordered libraries; direct-file plans and runs also retain adjacent task recipes and their trust checks. Execution validates provider options before factory effects, finalizes before success, and owns signal cleanup; JSONL parsing, binding and cleanup failures share one error and terminal after closeout, preserving structured refusal codes and recovery guidance. `--proof` requires `--plan` before provider construction. Execution and overlay-failure hints retain project targeting and use supported commands or evidence paths. Standalone manifest/artifact invocations retain their optional project root, library and trust controls during caller migration.
- Explicit gateway URLs reuse their URL-matched profile credential even when another profile is active. Matching ignores host case, default ports and trailing slashes; a profile without a secret disables discovery. Inherited `GW_URL` and checkout-derived remote URLs require a matching profile and report a corrupt profile store; locally derived loopback sandbox URLs retain local discovery. File gateway secrets stay out of the exported environment. Gateway health recognizes all loopbacks, and `credential issue` updates the URL-matched profile.
- Export node pool environment and machine identity when bootstrap loads local slot variables, preserving operator tool paths when resolving remote slots.

- An invalid `gateways.json` error names the file, and the profile for a bad entry, but no longer quotes the file: the JSON parse message echoed part of a stored secret. A profile that is not an object with a string `url` (and a string `secret` and a `token` or `password` `authMode` when set) is now refused by name instead of failing later. `farmslot up` reports the browser open on its own `browser` line instead of claiming on the dashboard line that it connects; without TLS it adds that the HTTPS page needs `farmslot certs setup`.
- `farmslot up` no longer prints the gateway token. The dashboard link (and `hostedDashboard` in `--json`) lists the gateways without the token, so the Command Center asks for it or reuses a stored one. `--json` also drops its `token` field, which nothing read. `--print-connect-url` prints the auto-connect link with the token (`connectUrl` and `token` in `--json`), including when the gateway is already running. The browser `up` opens still gets the auto-connect link.
- `farmslot project add` refuses a slot repo, existing, freshly cloned or under an unchanged pack, that cannot check out the project's default branch (for example a `--single-branch` clone), naming the fetch refspec or missing ref.
- `farmslot run get` prints, per step, its queue time, run time and last progress after the run JSON (`find-slot: queued 2m10s · ran 3s`).
- `farmslot graph add-edge --condition published` adds a stack edge: the target node starts on top of the source node's published PR.
- `farmslot update`, `install.sh` and the onboarding doctor build every workspace the CLI depends on with `yarn workspaces foreach --recursive --from @farmslot/cli --topological run build`, so the list comes from the checkout being built, including an older one pinned with `FARMSLOT_REPO_REF`. Before, update built a hardcoded package: an update from a revision older than the `recipe-harness` → `recipe-runner` rename failed, and `agent-runtime` was never rebuilt. The doctor also checks `agent-runtime`'s build output.
- Resolve existing task paths against the caller's working directory and send absolute paths. Upgrade the CLI on every node before upgrading the gateway, which rejects new relative task paths. Existing stored runs remain readable.

- Keep raw RPC calls for simulator boot and its Metro dependency open long enough for cold starts.

- Remove `--review-validation-depth` from `run create` and `dispatch preview`; use `--flow-type qa` with `--qa-profile` for runtime validation.

- `--role subtask` is rejected: a child checklist unit is observed through its files, never given a session, so `run session` validates against the dispatchable roles instead of the full role list.

- `farmslot run gate --action` documents `approve-publish-unresolved`.

- `farmslot execution-template` no longer shows a run-mode column or accepts `--run-mode` on `new`; `--run-mode` elsewhere is optional and matches project default rules.

- Pool onboarding accepts optional `pi_path` for the PI coding-agent binary.

- Configure static-review publication and its PR team when creating runs.

- Select farm-owned QA profiles and JSON skill inputs with `run create` and `dispatch preview` using explicit `--flow-type qa`.

- Launch and preview static reviews with machine, depth and effort overrides, and show workspace placement.

- `farmslot pr list` asks the gateway for a fresh GitHub read; `--cached` accepts the gateway's warm copy and prints when it was fetched.
- `farmslot internal pr-recommendation --changes-requested` feeds the reviewer changes-requested fact into the shared recommendation rule.

- Configure server-owned native account assignments when creating nodes or with `principal bind-native-owner`.

- `farmslot run` reads the task flow from `inputs/handoff.json`, falling back to the pre-0.9 `inputs/template-provenance.json`.

- Support `run create --transport native` for opt-in structured worker sessions while retaining the default terminal transport.
- `farmslot run gate` lists and accepts `continue` on a timed-out interactive handoff so monitoring can be extended without SIGNAL.json.

- feat(machine): `farmslot machine status` and `machine restore` print `restore=<slot> (was
<original>)` when the Gateway re-homed a freed gate park onto a different slot, so an operator
  attaches to the slot the run actually came back into rather than the one it was parked from.
- fix(dispatch): `farmslot dispatch pressure-admission status` reports the EFFECTIVE state. With
  `FARMSLOT_DISPATCH_PRESSURE_ADMISSION` set on the gateway, it printed the stored flag — telling an
  operator `DISABLED` while dispatches were being refused. It now names the source, shows the stored
  setting alongside an override that supersedes it, and only claims dispatches are ungated when they
  are. Sustained-pressure dispatch prevention is now opt-in, so `enable` is an opt-in rather than a
  re-enable and the command copy says so.
- feat(resources): `farmslot resource capability status <slotId>` lists a slot's live leases and the fleet-wide queue behind the scoped claims they wait on, with each waiter's position, run, slot, and the run holding the claim. `resource posture status` names the claim a run is queued behind, and says when a claim is granted but its provider has not started, so a reservation nothing is completing is legible. A queued `capability acquire` reports the place in line it took rather than only that it was refused.
- feat(resources): add `farmslot resource posture status|preview|apply <runId>` and `farmslot resource capability acquire|release|stop-warm` for the ADR-054 run resource posture. Human output shows the Gateway's desired disposition beside the observed provider state per capability, with the warm deadline, the winning policy source, and the transition outcome.
- feat(resources): the resource commands report only what the Gateway observed. A provider is called stopped only when a stop was observed; a failed cleanup, a deferred stop, a retained lease, or a still-running provider is named as such, and `release --stop` reports the flag that was requested separately from what the result proves.
- feat(resources): `--json` emits one envelope, with the Gateway result at `data` on exit 0 and at `error.details` on exit 1. Any outcome where the request did not take effect exits 1, so a refusal is never mistaken for a change.
- feat(run): add `farmslot run session <runId> [--context <id>] [--role <role>]`, printing the reopen and tmux attach commands for an agent context's runner session on their own lines.
- fix(run): `farmslot run force-complete` accepts `--pr <n>` so an operator can attach an already-opened PR when marking a failed run done, and prints advisory effect failures after the run is already `done`.

- feat(dispatch): add `farmslot dispatch pressure-admission status|enable|disable` for the durable pressure-prevention kill switch (MANUAL-000109).
- feat(dispatch): `dispatch preview` prints the backend pressure admission decision (sustained samples, attributed causes, rejection code, refresh hint, exact override syntax); `run create` gains `--pressure-machine`/`--pressure-generation` to forward the previewed identity and `--pressure-override-reason` for a deliberate one-dispatch override (MANUAL-000109).
- feat(machine): add machine pause and restore previews, review-pinned execution with exact targets, durable status, selection controls, and partial-failure envelopes. `machine status` lists gate-parked runs — the slot disposition, the freed slot, the restore target, and the typed refusal from the last attempt on one line, with the preserved branch and tip beneath it — and `--json` carries the same list at `data.gateParks` beside the raw records. `machine status` probes nothing, so it reports the restore target without claiming the slot is free; `machine restore` is what asks. `machine restore` previews now print the same list with the Gateway's real availability verdict attached, and the header counts how many parks are actually holding a freed slot rather than how many are listed.
- feat(resources): add `farmslot resource pressure` for compact read-only machine trends, sampler health, and attributed process groups.
- feat(backlog): let `backlog update --project` repair an item's owning farm; the gateway clears project-owned slots, templates, app, prepare, scripted-runner, and launch-plan configuration.

- feat(execution-template): `options` human output lists domain-filtered sources with the `--domain` value that re-enables them (MANUAL-000076).
- feat(credential): `credential issue --secret-file <path>` writes the one-time secret to a new 0600 file (exclusive create, byte-exact) so remote node provisioning is scriptable without pseudo-TTY scraping; the machine envelope reports the path, never the secret (MANUAL-000102).
- fix(pairing): reuse one device code across every address advertised by `farmslot pair`.
- feat(auth): add principal and credential management, quiescent offline recovery, explicit pairing authority, and separate transport/authority reporting in auth status.
- fix(run): `farmslot run cancel` prints the failed cancel effects instead of only `Cancelled <id>`, so a still-claimed slot or unsettled backlog is visible to operators who are not using `--json`.
- feat(review): add `farmslot run review-chain` for the shared generation, verdict, diff-head, and reviewer-session trace.
- fix(roadmap): a failed `roadmap.get` after resolving a unique prefix now surfaces transport/auth/server errors instead of silently returning an incomplete item.
- fix(roadmap): `roadmap get <unique-prefix>` re-fetches by resolved id, so a prefix lookup carries the same delivery lineage and planning context as the full id instead of silently returning the bare list row.
- feat(roadmap): `roadmap get` prints implementation lineage (backlog refs, run families, PRs, findings, related planning context) and passes the shared projection through unchanged in machine mode.
- feat(backlog): `farmslot backlog refine` and `backlog refinement-session` commands for prompt-only, launch, and existing-session inspection.

- feat(recipe): validate structured run summaries and failure attribution alongside recipe artifacts.
- feat(backlog): add `farmslot backlog reconcile-run <ref> <run-id>` as a client of the shared repair action.
- fix(workflows): route run decision resolution through the shared protocol action contract used by the operator clients.
- fix(internal): allow non-Metro slots to export an empty `METRO_PORT`; hook expansion still fails with the existing teaching error when a template actually requires `{{metro_port}}`.
- feat(graph): typed `farmslot graph` family (list/show/create/add-node/add-edge/remove-node/remove-edge/activate/pause/tick/gate-resolve) for workGraph.\* parity with machine envelope + planning-status teaching errors.
- feat(internal): expose distinct slot-derived Metro ports, migrate legacy pool resources, and fail hook expansion with a named remediation when the resource is absent.
- fix(roadmap): count promotion backlog items from materialized drafts, not `targetProjects`. Requests with no drafts now say so instead of inventing a count, and project-filtered lists include unscoped global coordination items.
- feat: CLI operator parity v2 — roadmap full surface (+ `set-stage`, promote defaults to drafts); backlog `delete|archive|dequeue|upcoming`; `decision list|resolve`; run `pause|resume|force-complete|for-slot|grade|get-grade`; `dispatch queue list`; TUI surfaces for roadmap + decisions; method matrix requires notes on every `rpc-only` and generates `cli-exemptions.json`.
- Show optional execution-template descriptions and accept them when creating templates.

- feat: inspect execution-template options and dispatch runs with an exact template id.
- Validate retained traces against their recipes and artifact attribution.
- **BREAKING:** Recipe validate/run uses the static recipe dependency graph and exact resolution evidence; direct runs accept typed `key=value` parameters.
- security: dependency evidence readers derive canonical paths from validated digests.

- security: recipe runs honor inherited source provenance; direct operator runs remain trusted.

- fix: `execution-template` loads `@farmslot/agent-runtime` lazily inside its action handlers — the static import was evaluated at CLI startup, so a missing or stale agent-runtime dist broke EVERY farmslot command; the failure is now scoped to the subcommand with an `AGENT_RUNTIME_UNAVAILABLE` error naming the rebuild.

- feat: add `farmslot execution-template` (`list` / `lint` / `new`) for ADR-049 shared Markdown template discovery.

- chore: comment-only sweep — code comments describe rationale inline instead of citing ticket numbers (no behavior change).

- feat: `bug batch --enqueue-threshold <p>` — autonomous intake bridge (MANUAL-000036). After scoring, creates backlog items (sourceKind github/jira, flow `fix-bug`, tag `bug-intake`, status candidate — never auto-dispatch) for issues whose p(one-shot) — final score preferred, heuristic fallback — meets the threshold. Idempotent across re-runs (case-insensitive sourceRef dedup against the existing backlog incl. archived), skips issues whose validity check said `still_valid: false`, and reports per-item bridge failures without aborting the batch. Requires a reachable gateway only when the flag is passed.

- feat: `backlog create --multi-pr` and `backlog update --multi-pr/--no-multi-pr` mark items whose acceptance criteria span multiple PRs (finished runs return them to ready instead of auto-closing).
- feat: `farmslot bug triage|score|grade|validate|batch` — port the seven bug-pipeline scripts (`triage-bug.sh`, `score-bug.sh`, `grade-bug.sh`, `validate-bug.sh`, `batch-triage.sh`, `download-github-images.sh`, `download-jira-images.sh`) to a gateway-free CLI command family. Like `internal`, each verb runs in the CLI process, spawning `gh`/`curl`/`claude`/the project scorer as side-effect edges around the protocol decision cores (`parseBugInput`/`validateBugScore`/`deriveScoreKey` plus the new `normalizeLlmGrade`/`computeFinalScore`/`normalizeBugValidation`/`filterBatchIssues`); the batch display table is ported to `src/bug/display.ts`. Image download is folded into `bug triage --download-images` / `bug batch --download-images`. Machine mode emits the envelope with `code`+`userAction` errors; human mode gets ~200ms spinner feedback. Per-issue batch failures are surfaced (never swallowed). The seven scripts + `scripts/lib/batch-triage-display.py` are deleted and enforced by the `quality:retired-scripts` guard.
- feat: `farmslot slot monitor|show|soft-refresh|reopen|auto-refresh` — port the five slot helper scripts (`monitor-slot.sh`, `show-slot.sh`, `soft-refresh-slot.sh`, `reopen-slot-browser.sh`, `auto-refresh-slot.sh`) to CLI verbs. Decision logic (slot/resource resolution, harness-path validation, existence guards) lives in the gateway; ssh/tmux/CDP side-effects run through the shared `execOnSlot`/`execLocal` plumbing. `monitor` prints a worker-progress report (TASK status + branch + agent/tmux state + token usage); `auto-refresh --stop` tears the monitor down. The five scripts are deleted and enforced by the `quality:retired-scripts` guard.
- feat: `farmslot internal fixture-plan <slot>` — renders every fixture template/compose destination in one node pass (stage dir + `<dst>\t<staged>` manifest) so `sync-fixtures.sh` copies from the manifest instead of one `expand-template`/`render-fixture-template` node cold start per file (~40 → 1 on the largest packs). Compose selection seeds from the process environment, so a project's `compose.var` may name any exported variable (parity with the retired bash `${!COMPOSE_VAR}`), not just `FLOW_TYPE`/`APP`/`DOMAIN`.
- feat: instant-feedback rule — every human-mode CLI command and TUI action acknowledges within ~200ms via a spinner, first stream line, or immediate pending notice, so no long operation (prepare, release, dispatch, backlog dispatch, bundle import, TUI connect) sits silent until it completes. Spinners/notices go to stderr only and are suppressed in machine mode (`--json` or non-TTY stdout), keeping stdout a single pure envelope even when stdout is piped while stderr stays a TTY.
- refactor: rename the branch-maintenance flow `merge-main` → `update-branch` in the `run` command flow-type map.
- Active-development baseline; add user-facing changes here before release or package publication.

- Accept `--node-support-dir` in `internal fixture-plan` and render it as `{{node_support_dir}}`.
- Hosted task init carries the gateway-derived `publicationReview` terminal-contract flag as it does `claimReviewGate` (ADR-062 Amendment 18).

## 0.3.0 - 2026-07-13

- feat: TUI viewport windowing — fleet/backlog lists scroll inside the terminal height with a position indicator (38 slots no longer overflow a 30-row terminal); Enter on a runs row opens a run-detail pane (status, flow, ticket, slot, mode, gate history via `run.get`), Esc closes it.
- feat: `farmslot pair` emits the machine envelope in `--json`/non-TTY mode (QR payload under `data.payload`; teaching `NO_PAIRING_ADDRESS` error) — the last raw-JSON command migrated.
- feat: shell completions are generated from the live commander tree (zsh/bash/fish), so `backlog`, `tui`, `internal`, `fleet find-slot`, and every future command complete without manual list updates.
- feat: bash retirement (port-then-retire) — `release-slot.sh`, `pr-status.sh`, `find-slot.sh`, `dispatch.sh`, `migrate-task-root.sh`, `validate-tmux-driver.sh` deleted with all callers repointed to the CLI; `check-slot.sh`/`prepare-slot.sh` remain as deprecated shims while project packs still reference them; a `quality:retired-scripts` CI guard keeps retired scripts unreferenced by live code.
- feat: `farmslot internal session-usage <slot> <snapshot|report|total>`, `internal pr-recommendation` (PR facts → recommendation token), `internal parse-bug-input <github|jira>` (stdin JSON), `internal derive-score-key`, and `internal validate-bug-score`; raw plumbing modes across all internal verbs now fail with stderr + exit 1 (never an envelope on the data channel) — the decision cores behind `session-usage.sh`, `pr-monitor.sh`, `triage-bug.sh`, and `score-bug.sh`, which are now fetch/format shells.
- feat: `farmslot internal` plumbing verbs (gateway-free, powered by `@farmslot/slot-config`): `slot-vars --shell`, `resolve-slot [--by-repo] [--raw]`, `project-vars --shell`, `project-field --raw`, `expand-hook --raw`, `expand-dispatch-cmd --raw`, `expand-recycle-cmd --raw`, `render-fixture-template` — `scripts/lib/slot-common.sh` delegates to these instead of re-deriving slot/hook/template logic in python heredocs; `scripts/find-slot.sh` becomes a thin wrapper over `fleet find-slot`.
- feat: guided dispatch wizard — bare `farmslot dispatch` (and `farmslot run create` without `--ticket`/`--task`) on a TTY opens a @clack/prompts picker: project → backlog item or ticket/PR ref + flow → slot (auto-picked via the shared selection core, overridable) → confirm. Backlog route dispatches through the same markReady→enqueue→tick pipeline as `backlog dispatch`; machine mode refuses with teaching `DISPATCH_WIZARD_REQUIRES_TTY`.
- feat: `farmslot fleet status --watch` — live fleet table re-rendered from `fleet.updated` broadcast events over one authenticated connection (no polling); `q`/Ctrl+C exits; machine mode refuses with `WATCH_REQUIRES_TTY`.
- chore: TUI stack upgraded to current majors — Ink 7 + React 19 (React 19 types drop the global `JSX` namespace; ADR-050 amended). Repo Node floor raised to 22 (Ink 7 requires it; the installer already provisions the engines version). `GatewayConnection` gains `onClose` so long-lived consumers (watch, TUI) can react to socket drops.
- feat: `farmslot fleet find-slot --project <name>` / `--slot <id>` — TypeScript port of the `scripts/find-slot.sh` decision core (selection scoring + per-slot blocker reasons), envelope-emitting with discriminated teaching errors (`FLEET_STALE`, `NO_SLOT_AVAILABLE`, `SLOT_NOT_FOUND`, `SLOT_UNAVAILABLE`, `NO_PROJECT_SLOTS`).
- feat: `farmslot tui` — interactive Ink operator TUI over one authenticated gateway connection: fleet (stale banner, ghost suppression), backlog (dispatch / close-shipped), runs (gate resolution), recovery diagnosis, and live `slot prepare` progress; refreshes from `fleet.updated`/`backlog.updated`/`run.updated` events. Machine mode (`--json`/non-TTY) refuses with a teaching `TUI_REQUIRES_TTY` error. Architecture in ADR-050.
- feat: backlog operator loop — `farmslot backlog list|get|create|update|enqueue|dispatch|close-shipped` and `farmslot run list|get|gate|cancel|archive`, all envelope-emitting and RPC-only.
- feat: machine envelope — `fleet`, `slot`, `run`, `runs`, `dispatch`, and `doctor` emit `{schemaVersion, command, status, exitCode, data|error}` under `--json` or non-TTY stdout; error envelopes always carry `userAction`; documented at `docs/reference/cli-machine-envelope.md`.
- feat: fleet status shows a loud stale banner and never suggests prepare/dispatch from stale or ghost slots; gateway errors surface their `userAction` as a `Next:` line; failed commands exit non-zero; `fleet refresh` no longer probes machines twice.
- docs: `pickStreamOutput` describes prepare's single `script.output` channel; the slot stream filter already ignores every other event (comment/test only, no behavior change).
- feat: `farmslot recipe validate` accepts multiple recipe files (`recipes/*.recipe.json`) and exits non-zero if any is invalid, so it works as a PR gate. Adds `--library-source <name=path|path>` (repeatable) for a static resolve-check of library-composed recipes, and `--emit-resolved` to write each recipe's self-contained `resolved-recipe.json` (the full composition).
- feat: `farmslot recipe artifacts validate` checks the recipe document against Recipe Protocol v1 (validating `$schema` matches `schema_version` when present) and no longer double-counts recipe-document findings.
- fix: `farmslot project add` now seeds each slot repo with a baseline `agentic-runtime.json` during registration and preserves an existing prepared runtime context on re-add/repair, so slot metadata exists before preflight without clobbering selected simulator/device fields.
- feat: add `farmslot certs setup` — provisions a locally-trusted TLS cert (via mkcert) under `~/.farmslot/certs/` covering localhost and this machine's LAN address, so the gateway can serve `wss://` for the hosted HTTPS Command Center (teaching error if mkcert is missing).
- feat: `farmslot up` picks up the `certs setup` cert automatically — it starts the gateway with TLS and leads the hosted Command Center connect payload with the `wss://` candidate (keeping `ws://` as a fallback for http-origin use), restoring the hosted-CC → local-gateway path that Chrome 150 broke.
- fix: `farmslot uninstall` no longer crashes with a raw `ENOTEMPTY` and half-purged state when a writer is active in the workspace. Each removal step is isolated — a failure records the path and the run continues (so the PATH symlink is always removed, never left dangling) — and before deleting, uninstall stops workspace-scoped watchman watches and sweeps leaked processes still holding the tree (e.g. a `tail -F …/metro.log`). `--purge` now removes the entire workspace dir including files farmslot did not create (pack installer markers), and re-running over a half-removed workspace completes cleanly. Anything that still cannot be removed is listed with a teaching escape and a non-zero exit instead of a stack trace.
- feat: add Recipe Protocol artifact-package validation helpers for `farmslot recipe artifacts validate`.
- feat: `farmslot doctor` shows where the resolved `capture-helper` binary came from — env overrides (`CAPTURE_HELPER_PATH` / `SITEED_CAPTURE_HELPER_BIN`) are surfaced as `(via <VAR>)` on both the passing and failing capture check, so "why is it using that binary?" self-answers.
- fix: `slot prepare` output no longer prints each line twice — CLI handler now filters to `script.output` events, ignoring the duplicate `slot.prepare.output` events emitted by the prepare stream.
- fix: `farmslot doctor` warns when the local gateway bind is loopback-only and blocks Companion LAN pairing.
- feat: add `farmslot roadmap request-promotion` for file-backed roadmap promotion review requests
- feat: rename the team overlay to "domain" (`--domain`, pool `domain`) and add `farmslot domain ls` to list discovered domains
- feat: gateway profiles (ADR-036) — `farmslot gateway add/remove/list/use`, global `--gateway <name>`, machine-level `~/.farmslot/gateways.json`
- feat: `farmslot login` / `logout` / `auth status` against the existing gateway auth/pairing flow; doctor gains a per-profile Gateways section
- feat: `farmslot doctor`, `farmslot project add <pack>`, `farmslot update`, and `farmslot workspace init` — one-command onboarding from install.sh to validated farm slots (#27)
- feat: runner auth detection (missing / inactive / authenticated) gating install, workspace init, and doctor
- feat: `--json` output for doctor, project add, update, and workspace init (child output routed to stderr)
- fix: `farmslot uninstall --purge` no longer crashes with `ENOTEMPTY` — tears down each slot's tmux session (exact-match `kill-session`, drops its watchman watch if any) before removing repos, and `rmSync` now retries on `ENOTEMPTY`/`EBUSY` as a safety net for any straggler write
