# Changelog

All notable changes to `@farmslot/recipe-cli` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.41.0 - 2027-01-01

- `review checklist` writes the parity row as `N/A` in a blind eval and does not name the reference checkout.
- A completed single-action `call` keeps `trace.json`, `summary.json`, `artifact-manifest.json` and what the action captured, plus `diagnostics.json` when it failed or has findings to review, instead of a full recipe package of about 14 files. Its timings are in `summary.json` under `call`; its inputs are only on stdout. Recorded calls, calls that run another recipe, and `run` keep the full package.
- `call --help` says to omit `--artifacts-dir` for exploratory calls.
- A trimmed `call` keeps the action's own artifact when it is named like an engine file, such as `recipe.json`.
- An evidence page read while a finished `call` is being trimmed reads the package again instead of failing when a directory disappears.
- Add `verifySelectedTaskAsync`, which verifies a task's retained tooling with overlapping reads; repinning a task uses it.

## 0.40.0 - 2026-12-29

- `--record-video` is refused with `RECORDING_UNSUPPORTED` and the provider's reason when the adapter sets `recording.unsupportedReason`. Such an adapter is no longer suggested as one that records.

## 0.39.0 - 2026-12-28

- Binding a task records the git commit, or `<package>@<version>`, that each recipe library was pinned from. Pinned copies have no Git history, so their revision was lost.
- `status` shows a criterion as `weak`, not `proven`, when its recipe ran with uncommitted changes or on a commit other than the checkout HEAD.

## 0.38.0 - 2026-12-27

- Recipes in an unsandboxed blind trial without a trial CDP port use the slot's browser instead of refusing to run. A sandboxed trial still requires its allocated port.
- Add `bundleRunEvidence` to the harness entry: stills as WebP and one bounded clip per case.
- The run evidence page now lives in `@farmslot/evidence-viewer`; the harness still exports it.
- `bundleRunEvidence` builds mode `off` bundles without encoding media, and takes `admit` to leave out stills and recordings that were not selected for publication.
- `pr-proof.md` for mode `off` names no evidence page.
- Share the pull request table with `farmslot recipe bundle --publish`: long criterion text is shortened, and `_www.` addresses no longer become links.
- A source-locked invocation (inherited `FARMSLOT_SOURCE_RECEIPT`/`FARMSLOT_SOURCE_LOCK_DIGEST`) refuses provider resolution without a verified source binding (`SOURCE_LOCK_REQUIRED`), refuses provider roots outside a declared source or the locked pack (`SOURCE_UNDECLARED`), refuses bindings from another lock (`SOURCE_DRIFT`), and ignores `*_PACKAGE_ROOT` variables.
- Task-bound `recipe run`/`call` inside a source-locked run reopens its declared source provider through the verified binding instead of failing with `SOURCE_LOCK_REQUIRED`.
- A locked retained task accepts `--library` naming its own recorded library and refuses any other library override with `SOURCE_UNDECLARED`.
- `withProjectRecipeHost` accepts `recipeLibraries` to bind only the named project libraries. A task bound that way keeps to them: `RECIPE_LIBRARY_PATH` and the personal library no longer add to it.
- `RECIPE_LIBRARY_SELECTION`, a comma-separated list of library names, limits a project's recipe commands to those libraries when no task binding names a selection. Eval trial workers get it.
- Add `standaloneActionManifest`: the manifest a run names, or a built-in one for the runner's core actions without `manual`.
- Add `runEvidenceRevision` and `renderEvidencePrMarkdown` to the harness entry: the commit a run proves, and a bundle as pull request text. `bundleRunEvidence` also returns `runPassed`.
- Blind recipes pin the trial-allocated browser CDP port whenever the worker runs in a blind eval capsule (`FARMSLOT_BLIND_TRIAL=1`), including proof trials that launch without macOS Seatbelt.
- `recipe run` in a QA task now records a failed case against its acceptance criteria instead of dropping it.
- Catalog retry tests load fewer modules per process and no longer time out on a busy machine.
- The exit-code-only warning for test commands recognizes more runners, such as pytest, Playwright, `node --test` and `go test`, and quoted commands. `transcript` shows each claim's evidence class.
- `run --plan --proof` refuses a proving `ui.wait_for` that cannot follow a `ui.navigate`, UI input or, for an absence check, a presence check, and names the rule in the finding.
- Live proof checks replay the `proofInferenceVersion` the package was recorded under, and refuse an unknown version.
- Reuse `@farmslot/recipe-runner` `commandHelperPaths` preflight so dynamic or missing `command` node helper paths report the static relative-path rule, and write task acceptance verdicts before advancing `latest-valid-recipe-run.json`.

## 0.37.0 - 2026-12-18

- Accept a provider whose package name is `recipe.provider.package` or one of `recipe.provider.packageAliases`. A provider root that carries an allowed name resolves its own module first, so an ancestor or global install of another allowed name cannot shadow it; other names still fail with `PROVIDER_SOURCE_MISMATCH`. The binding records the package name actually found, and task reopen keeps the aliases.
- Preserve `bundledLibrary` identity on retained task bindings (`withTaskProjectHost`) so only the canonical provider-bundled library is omitted from synthetic `config.recipe.libraries` on task reopen while separately registered nested libraries stay resolved from their verified retained copies under `receipt.pin`.
- `farmslot task mark <task> <N>` on a blocked run no longer exits 0 without marking anything: a stale proof claim is re-stamped in place, and any other step exits 1 naming `farmslot task mark <task> start` bound with `--checklist` and `--signal` to the refused checklist, and a step a blocked child owns names that child. Both this command and `./mark` now share one rule.
- `checklist mark` passes the command that ran it to the mark engine, so a review loop through a host CLI is refused like one through the task shim.
- A configured provider or library `revision` is now a minimum commit: descendant checkouts pass, behind or diverged ones still fail. Set `exactRevision: true` or `RECIPE_EXACT_REVISION=1` to require the exact commit.
- A floor that is not a commit SHA, or that a shallow or history-less source cannot show, fails with Git's reason and a fetch or deepen hint instead of "not an ancestor". A verified floor is reused through prepared source metadata, so a warm call on a checkout that supports that reuse starts no Git process for it; a source rooted in a subdirectory of a checkout uses the fresh-check fallback and checks again.
- `task mark <step>` on a completed task now records the re-mark completion asks for when the step's proof is newer than its claim. The verdict and its timestamp stay as written, and the next `mark complete` publishes a newer terminal signal.
- Learning-capture warnings now name a closeout command that exists (`farmslot task closeout <task-dir>` from the farmslot CLI) instead of `farmslot recipe checklist closeout`. Hosts can set `closeoutCommand` to spell their own.
- The retry command in those hints quotes the task path, so it still runs when the path has spaces.

## 0.36.1 - 2026-12-08

- Active-development baseline; add user-facing changes here before release or package publication.
- Align published workspace dependency ranges with the `@farmslot/protocol@0.95.0` cohort (`@farmslot/protocol@0.95.0`, `@farmslot/adapter-sdk@0.31.8`, `@farmslot/agent-runtime@0.53.0`, `@farmslot/recipe-runner@0.52.11`).

## 0.36.0 - 2026-12-07

- Support optional `domains?: string[]` scoping on `recipe.libraries[]` in `resolveProjectContext` using `@farmslot/protocol`'s `libraryAppliesToDomain`: libraries with non-empty `domains` are only resolved, revision-checked, and mounted when the active domain matches (precedence: explicit option/flag > runtime binding > slot > `FARMSLOT_DOMAIN`/`MM_HARNESS_DOMAIN` > pool > `recipe.domain`), emit a concise skip diagnostic on stderr when skipped, and preserve backward-compatible behavior across all domains when `domains` is omitted or empty.

## 0.35.39 - 2026-12-02

- Enable `lintRedactedParams` only on the recorded root recipe in `validateRecipeAdapterAware` so child dependency parameters are not rejected by invocation redaction lint.
- `status --watch` shows the running recipe's position from the runner's pending flow: a bar and `N/total` when the total is exact, `step N · M done` when the graph branches, and the enclosing recipe calls. It also shows how long the current step has run and the last three finished steps.
- Hosts can pass their evidence page (`evidenceTemplate`); `status --watch`'s `v` key serves it, so a host shows one page from every entry point.
- Abort `spawnScriptStreaming` leaves cleanly when `forward: 'original'` hits a closed `stdout` pipe (`EPIPE`), preventing streaming commands like `logs --follow | head` from hanging after the reader exits.
- Fall back to `~/.ssh/config` alias parsing and hostname validation in `resolveSshHost` when `ssh -G` fails (such as inside macOS Seatbelt reviewer sandboxes), so `mark` and project repository identity resolution keep working without requiring passwd/uid resolution.
- `doctor --fix` reports why each fix failed: a `reasons` map (fix id to its reason) in `--json` and the `--json-stream` `complete` event, one `  <id>: <reason>` line under the human summary, and the reasons inside `DOCTOR_FIX_INCOMPLETE`'s message, so `prepare`'s step summary shows them too. A thrown fix error is reported only through its `publicMessage` string, in the stage line too; any other error is withheld, since a raw message may carry a secret.
- `--help` inside a prepared slot never fails on the slot context: a library adapter that has not registered yet shows its port as `dev server :<port>`, and an unreadable context file or a non-string, non-port field gives no slot line or leaves that field out.
- A live adapter can declare its failure: when it writes `{ "error": { "code", "message", "userAction", "public": true } }` to its output before a non-zero exit, `run` and `call` report that failure (exit 1) instead of classifying the failure text. The code goes into `--json` (`run` and `call`) and `run --json-stream` as `error.code`, with `message` and `userAction`; human output prints the message and `Next: <userAction>`. The declared next step outranks the platform's wording for a violation in every output. `public: true` is the adapter's statement that message and userAction carry no secret, since they are printed and kept in the trace (`error_details`). The code must match `^[A-Z][A-Z0-9_]+$` and may not be one the classification reports itself (`CAPTURE_INTERRUPTED`, `APP_LOGIC_FAILURE`, …). Any other output keeps today's behaviour.

## 0.35.38 - 2026-11-30

- Depend on `@farmslot/adapter-sdk` 0.31.5, so consumers resolve one copy of `@farmslot/protocol` and `@farmslot/recipe-runner`.

## 0.35.37 - 2026-11-30

- Recipe parameters accept "3" or 3 interchangeably, through `@farmslot/protocol` 0.92.6.

## 0.35.36 - 2026-11-29

- Add `lint <recipe>`: checks schema and action-manifest validity, `proofTargets` claims against the registered criteria of `--task-dir` (with the exact registered and supplied text), and command-node shell quoting, including `node -e`/`-p` payloads the shell splits or that do not compile, where `node` is the program of a simple command. Claim checks use the runner's text and kind rules. Required parameters supplied at run time are not reported, but references to parameters the schema does not declare are, and a recipe without `paramsSchema` accepts none. Nothing in the recipe runs.

## 0.35.35 - 2026-11-25

- Uses recipe-runner 0.52.5: `ui.wait_for` on a busy page ends with its own timeout instead of a raw CDP timeout.

## 0.35.34 - 2026-11-25

- `checklist mark N` on the completion row (the last row, which says to run `mark complete`) shows the completion guidance after the run completes, then stages the learning package unless the row waives learnings, as `mark complete` does. agent-runtime 0.51.1 completes the run for that row, but the CLI keyed staging on the typed step, so the run completed without a learning package.

## 0.35.33 - 2026-11-25

- `status --watch` and the task view list only the worker checklist's child units. A reviewer's unit on `REVIEW.<context>.md` step N no longer shows as child work under the worker's step N.
- Republished in the 25 Nov cohort release with the other @farmslot packages, so an install resolves one copy of each.

## 0.35.32 - 2026-11-23

- Pin the Recipe Runner 0.52.2 cohort.
- Add the `transcript` artifacts format: a deterministic, redacted transcript of a retained attempt (node results with asserted values, recipe digest, clean commit, network, claims) for headless proof; Markdown includes it in the Validation Logs when `transcript` is set.
- `logs --full` prints the whole selected log and exits; only `--follow` keeps `tail -F` open and announces a live follow (`--full --follow` still streams the whole log).

## 0.35.31 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.

## 0.35.30 - 2026-11-21

- Read active invocation progress from a run folder while HUD is off.

## 0.35.29 - 2026-11-21

- Keep the invoked executable in action detail hints and display category names that can be copied into filters.

## 0.35.28 - 2026-11-21

- Group human action lists by category and show short descriptions, a four-parameter preview, visible risk labels, and a shortcut to full details and call examples.
- Preserve explicit catalog choices in detail commands. Project CLI detail hints also carry provider authorization explicitly supplied by the operator.

## 0.35.27 - 2026-11-20

- Retain named catalog selection and root identity through preflight and recovery so reports can bind timing to the selected recipe. After upgrading, regenerate and reapprove outstanding plans for named recipes.

## 0.35.26 - 2026-11-19

- Pin the structural inventory SDK cohort while retaining public protocol 0.91.0.

## 0.35.25 - 2026-11-19

- Preserve explicit operator library flags in catalog retry hints without authorizing discovered or task-local adapter modules.

## 0.35.24 - 2026-11-19

- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.35.23 - 2026-11-19

- Provide composed evidence metadata through the existing folder reader and keep the shared evidence entry portable for browser consumers.

## 0.35.22 - 2026-11-19

- Let embedded prepare hosts opt out of verification during launch so fixtures can establish readiness before the existing final verification. The default order and failure handling remain unchanged.

## 0.35.21 - 2026-11-18

- Align published dependencies with @farmslot/adapter-sdk 0.28.7, @farmslot/agent-runtime 0.50.0, @farmslot/protocol 0.90.0, @farmslot/recipe-runner 0.48.0.

## 0.35.20 - 2026-11-18

- `withTaskProjectHost` accepts the receipt its caller already verified, so a task command hashes the retained tooling once instead of twice. A receipt for a different binding is refused.

## 0.35.19 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.
- Control bundle reuse fixture clocks so unrelated ancestor-directory writes cannot make them flaky.
- Stabilize bare-import bundle reuse validation when fixture writes share the build timestamp.

## 0.35.18 - 2026-11-17

- Align exact dependency pins with the JSON proof diagnostic release.

## 0.35.17 - 2026-11-17

- Align exact dependency pins with the implementation-isolated prepared-cache release.

## 0.35.16 - 2026-11-17

- Refuse unbound recipe execution in checkouts with task storage unless explicit diagnostic mode is selected, with a same-invocation task-binding recovery command; reject conflicting bound-task and diagnostic options.
- Refuse missing required task action implementations before execution and report the declared root and exact script lookup paths.
- Associate checkout recipe outputs with their initialized worker for safe release cleanup.

## 0.35.15 - 2026-11-16

- Reuse prepared provenance and library metadata while preserving drift boundaries, provider import checks and execution-affecting configuration inputs.

## 0.35.14 - 2026-11-16

- Await issue-buffer arming and collection so adapters can reuse an existing bridge without helper processes.

## 0.35.13 - 2026-11-15

- An operation log now holds what its command printed, not only what it spawned. `recordCommandOutput` was reached from the spawned-leaf and live-adapter paths alone, so a command doing its work in process — a `run` walking recipe nodes, `doctor`, `prepare` — left the empty log the operation created: one live task had 14 of 15 logs at 0 bytes, including both failed runs. The command journal now tees the process stdout/stderr into the active operation for its lifetime. A leaf whose output is captured but never printed is still recorded explicitly, so nothing is logged twice. `spawnInherit` hands the terminal to its child, so interactive and follow leaves remain unlogged.
- An operation log stops at 2 MiB and ends with one line naming the bytes it kept, the limit, and the bytes dropped, so a verbose run cannot fill a farm node's disk and a reader is never left guessing whether the log simply ended. A write that crosses the cap keeps the whole lines that fit; one that cannot end at a line break is withheld, and a truncated log is cut back to its last newline, so it ends on a whole line. A log with no newline at all is left as written, since there is nothing to cut back to.
- The `farmslot_mark` tool schema leads with a checklist step number as the normal value and marks `complete`, `blocked` and `no-change` as ending the run. Its exemplar values were lifecycle words with no step number in sight, which is what GLM eval ee2a98b8 said made `complete` look like a mid-run step.

## 0.35.12 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.35.11 - 2026-11-15

- Align exact package dependencies with the protocol 0.85.0 and runtime 0.48.0 release cohort.

## 0.35.10 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.35.9 - 2026-11-14

- Reuse a recipe's prepared runner when healing changed nothing, retaining provenance checks and rebuilding after recovery or environment changes.

## 0.35.8 - 2026-11-13

- Use the runtime 0.46 catalog snapshot contract for hosted task initialization.

## 0.35.7 - 2026-11-13

- Reuse the authorized plan when the runner stays unchanged and runtime preparation explicitly reports no changes.

## 0.35.6 - 2026-11-13

- Keep blind recipe runs and calls on their allocated trial browser when slot context or explicit CDP options name the protected slot browser.
- Resume retained tasks with their verified provider copy when a rollout removes the pool-selected installation, recording the fallback and actual provider identity.
- Preserve literal file URLs when generating live adapter imports.
- `call` records where its time goes: each phase's wall and CPU time, the child processes it started and how often it built a runner or took a provenance snapshot, in `call-timings.json` beside the call's evidence, as `timings` in `--json`, and as one `Timing:` line in human output.
- `call` plans its action once: it keeps the runner and plan it made before healing unless healing installed the overlay, recovered the runtime or changed the run environment.
- `call` binds its provenance from before its runner bundles any action: the start snapshot comes before the manifest is read and the runner is built, and an edit after it refuses the call before its action runs. Each snapshot reads a Git source root with one `git status --porcelain=v2 -z --ignore-submodules=none` (HEAD from the repository's files, the bytes of every listed path hashed, renames and copies read from their structured records; the full diff only for an untracked directory, a submodule or a symbolic link), every Git command runs with `gc.auto=0`, `maintenance.auto=false`, no hooks or fsmonitor and `GIT_OPTIONAL_LOCKS=0`, the work tree and origin of a directory are read once per process, and an installed package is hashed once per version.
- A plan is checked again before execution only when the platform prepared its runtime after it was made, and this process's own start time is read once for the journal and the checkout lock.
- `call` names its one action to the host's runner (`plannedActions`), and a live adapter bundle is cached by the exact bytes esbuild read and every `package.json`, `tsconfig.json` and `node_modules` entry that could change how an import resolves: a later call reuses it until one of them changes, and a bundle whose inputs changed while it was built is not cached.
- `call` records no video unless `--record-video=full-run` (or `--record`) asks for one, and `--record-video=off` needs no `--recording-reason`; recipe runs keep recording UI proof by default.

## 0.35.5 - 2026-11-13

- Republish the 0.35.4 sources against recipe-runner 0.46.14, adapter-sdk 0.27.4 and agent-runtime 0.45.11 so consumers load one copy of recipe-runner and adapter-sdk, including the CDP broker that honours `FARMSLOT_BLIND_BROKER_DIR`. Only the version and the dependency pins changed.

## 0.35.4 - 2026-11-12

- `status --watch` groups the page into task, now, acceptance and checklist sections with colored headings, shows the approved implementation plan (`inputs/plan.md`, its hash, approver and base) and the active step, leads "now" with the innermost running operation, and keeps acceptance criteria to one line in a terminal.
- Pressing `v` answers with a highlighted, short-lived message, and before the first recipe run it opens the newest `call` evidence made during the task.
- When a `call` input fails validation and its value reads like several `key=value` inputs quoted into one argument (such as `"provider=hyperliquid network=testnet"`), the error says to pass each separately; a value its parameter accepts runs as given, and validation help suggests the nearest parameter for an unknown action input (nested fields keep the validator's message) and the parameter whose values include a misplaced one (`Did you mean 'market_mode="pro"'?`); a suggested assignment keeps its value's type and is quoted for the shell. Help for a sensitive parameter, or one suggested for it, shows `<redacted>` and a `<value>` placeholder instead of the value. Echoed inputs also redact a key that misspells a sensitive parameter (`pasword=...`).
- `call` prints the absolute path of each screenshot it took (not stills from a recording) (`Screenshot:` lines, and `screenshots` in `--json`).
- `call` teaches a value of the wrong type with parameter help, for example `value expects a string; got number 2400. Quote it: 'value="2400"'`.

## 0.35.3 - 2026-11-12

- Operation pruning also removes records left `running` by a process that died, so the operations directory stays bounded and `status` reads stay fast.
- `status --watch` caches the checkout branch and head until HEAD or its ref changes, so an idle watch spawns no `git`.

## 0.35.2 - 2026-11-10

- Republish against recipe-runner 0.46.12 so consumers load one copy of it, with the fixed-element visibility fix.

## 0.35.1 - 2026-11-09

- Align protocol 0.83.1 and its matching dependency set so legacy path tools keep JSON output clean with one protocol instance.

## 0.35.0 - 2026-11-09

- The harness serves a read-only local run evidence page (`serveRunEvidence`) from a Recipe v1 run folder, with a default layout, project templates (`loadRunEvidenceTemplate`), live reload while a run is in progress and the run history beside it. A run's human output ends with a `view:` command unless `project.json` `recipe.viewer.link` is false; hosts name it with `viewCommand`.
- `status --watch` takes `v` to serve and open the live evidence page of the current recipe run; the footer shows the key and the page URL.

## 0.34.4 - 2026-11-09

- The command journal, task view and checkout lock work inside the worker sandbox, where `ps` fails with EPERM: an unknown owner identity falls back to a liveness check, so a live owner is never reclaimed.

## 0.34.3 - 2026-11-09

- `run --json` reports a refusal before execution (preflight, checkout lock, runtime prepare) as the run JSON error envelope on stdout (`stage: "authorize"`, `error.code: "RUN_AUTHORIZE_FAILED"`, exit 1) instead of stderr text only, for example a second attempt into a retained `--artifacts-dir`.

## 0.34.2 - 2026-11-08

- Warn once when an opaque runtime suppresses the recipe HUD, including a stronger warning for explicit `--hud show`, and retain its unavailability in the run summary and trace.
- Republish against protocol 0.82.2 and the current package set, so consumers load one copy of each Farmslot package.

## 0.34.1 - 2026-11-08

- Keep recipe acceptance artifacts bound to the task when execution targets a separate app checkout, and honor explicitly authorized provider environment roots without changing retained task receipts.

## 0.34.0 - 2026-11-06

- Carry project recording resource declarations into the hosted invocation context.

## 0.33.0 - 2026-11-06

- Use recorded task checkout bindings and parent run lifecycle in task status views; keep watches open through review after worker completion.

## 0.32.8 - 2026-11-05

- Allow operators to bind legacy project tasks in place, retaining their evidence and freezing a missing configured CI check for the normal checklist mark.

## 0.32.7 - 2026-11-04

- Align published dependencies with the native delegation and recording-tail release cohort.

## 0.32.6 - 2026-11-03

- Align published dependency pins with the coordinated protocol, recorded-evidence and duplicate-timestamp timeline fixes.

## 0.32.5 - 2026-11-02

- Align `@farmslot/recipe-runner` 0.46.4, `@farmslot/adapter-sdk` 0.26.1 and `@farmslot/agent-runtime` 0.39.26.

## 0.32.4 - 2026-11-02

- Needs `@farmslot/recipe-runner` 0.46.3, `@farmslot/adapter-sdk` 0.26.0 and `@farmslot/agent-runtime` 0.39.23, so the CLI and the engine its project host creates both plan with it: a run refuses at plan time a visual or mixed claim that only shell commands and file or log checks prove, naming every refused claim, instead of recording it for the gate to reject.

## 0.32.3 - 2026-11-01

- Needs `@farmslot/protocol` 0.74.10 (`markdownFence`) and `@farmslot/agent-runtime` 0.39.20.
- A task binds each recipe library outside its provider to the copy retained in the task pin, not the shared checkout it came from: `inputs/recipe-binding.json` records the copy's path and fingerprint. The recipe-cook check that fingerprints the recorded library keeps passing when the shared checkout moves mid-run (run 461b1390 blocked on it). A `--library name=<shared checkout>` override in a task still resolves to the copy, and a repin compares libraries by the checkout they were retained from.
- Artifact markdown fences its blocks with the shared protocol `markdownFence`; output is unchanged.

## 0.32.2 - 2026-10-31

- `repinSelectedTask` repins a task whose own checkout changed its provider, after checking that the rest of the recorded selection still matches; it needs the matching `@farmslot/agent-runtime` release (ADR-068 Amendment 8).

- Record task acceptance through the runtime's shared engine-claim transfer, so it needs the matching `@farmslot/agent-runtime` release.

## 0.32.1 - 2026-10-29

- Align protocol 0.74.0, task runtime 0.39.8, adapter-sdk 0.25.2 and recorder runtime 0.46.2.

## 0.32.0 - 2026-10-28

- Use the pool-selected runtime provider for new and retained tasks, warn when the recorded harness version differs, and record the provider actually executed.

## 0.31.0 - 2026-10-23

- Align with `@farmslot/protocol` 0.65.0 and `@farmslot/agent-runtime` 0.38.0.

- Reuse passing CI receipts when a completed task is checked again.

## 0.30.1 - 2026-10-21

- Align with `@farmslot/protocol` 0.61.0, `@farmslot/recipe-runner` 0.46.1, `@farmslot/adapter-sdk` 0.25.1, `@farmslot/agent-runtime` 0.37.0.

## 0.30.0 - 2026-10-20

- Align with `@farmslot/protocol` 0.60.0, `@farmslot/adapter-sdk` 0.25.0, `@farmslot/agent-runtime` 0.36.0 and `@farmslot/recipe-runner` 0.46.0.

## 0.29.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.59.0, `@farmslot/adapter-sdk` 0.24.0, `@farmslot/agent-runtime` 0.35.0 and `@farmslot/recipe-runner` 0.45.0.

## 0.28.0 - 2026-10-19

- `checklist mark <task-dir> N` on a complete or no-change signal reruns step N when it declares a deterministic check and refreshes its receipt for the current tree; the signal stays complete and a failing check exits non-zero. Before, the mark was ignored, so a commit landed after completion left package preparation refusing with `ci.local_check … status stale` and no way to rerun the step. Other numbered marks and `start` stay ignored.
- Align with `@farmslot/protocol` 0.58.0, `@farmslot/adapter-sdk` 0.23.0, `@farmslot/agent-runtime` 0.34.0 and `@farmslot/recipe-runner` 0.44.0.

## 0.27.0 - 2026-10-19

- A task action manifest (`--action-manifest`) now adds to the action catalog instead of replacing it. Its declarations come first, and the runtime's own, the bundled library's and the selected libraries' actions stay available. Before, a task manifest dropped every official and library action it did not redeclare. The run passes the actions the task manifest provided to `summary.json` `taskActions`.

## 0.26.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.57.0, `@farmslot/adapter-sdk` 0.21.0, `@farmslot/agent-runtime` 0.32.0 and `@farmslot/recipe-runner` 0.42.0.

## 0.25.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.56.0, `@farmslot/adapter-sdk` 0.20.0, `@farmslot/agent-runtime` 0.31.0 and `@farmslot/recipe-runner` 0.41.0.

## 0.24.0 - 2026-10-19

- **Breaking:** the package no longer ships the `farmslot-recipe` executable. The `farmslot` CLI answers the same questions: `farmslot recipe run --list`, `run <name> --describe` and `run <recipe> [key=value…] --plan` for `list`, `describe` and `explain`, and `farmslot recipe actions`, `actions <query>` and `actions --action <name>` for `actions`, `search` and an action's `describe`. Outside a project, pass `--project-root <dir>` and `--library-source name=path`. `template` is the new `template` field of `describe`, and `completions` is `farmslot completion`. `runRecipeCli` and every other export are unchanged, so a host can still embed the same program. A library that `requires` `@farmslot/recipe-cli` now loads only in a host that embeds `runRecipeCli`, since the `farmslot` CLI provides only `@farmslot/recipe-runner`.
- `describe` adds `template` (`node`, `recipe`) to an action, and to a recipe that wins its ref's precedence; a node with a shadowed recipe's ref would call the winner, so that recipe has none.
- `DiscoveryCommandContext.usage` lets a host spell the commands discovery prints (`runCommand` and every hint) and the option that selects a library.
- The default harness host is `farmslot recipe`. It ships no executable of its own, so `HarnessHost.bin` is optional and `harnessExecutable()` falls back to the running script; a configured host still names its `bin`.

## 0.23.8 - 2026-10-19

- The runtime action catalog attributes a plugin's own manifest and its parent plugin's manifest to the selected library that holds them. Their actions keep that library's name, tier, trust, digest and `actions/` root. Before, they were labelled as the bundled library, so an inherited action's script resolved under the bundled `actions/`, and a plugin's own actions showed the bundled library as a shadow. A parent plugin's action that the bundled library also declares now lists the bundled library as its shadow. When selected library roots nest, the closest one owns the manifest.

## 0.23.7 - 2026-10-19

- The runtime action catalog refuses a selected library's action manifest that declares an official action or any observer (`ACTION_MANIFEST_INVALID`). Before, first-source precedence let it replace the runtime's declaration or add an observer to every run. Official actions and observers come from the runtime's own manifests or an explicit task manifest; libraries add namespaced custom actions (ADR-034 Amendment 6).
- A task action manifest's implementations resolve from `<root>/actions`, where `<root>` holds the manifest or its `manifests/` directory, unless a task action root is set. Before, they resolved from the manifest's own directory.
- An action no lower source shadows no longer records an empty `shadows` list.

## 0.23.6 - 2026-10-18

- Align with `@farmslot/recipe-runner` 0.39.5, whose capture-helper recorder waits for the host's capture slot instead of failing on `capture_busy`. Also moves to `@farmslot/adapter-sdk` 0.18.5 and `@farmslot/agent-runtime` 0.29.5.

## 0.23.5 - 2026-10-18

- Align with `@farmslot/recipe-runner` 0.39.4, whose runner waits for a restarted recording segment before each proof node. Also moves to `@farmslot/adapter-sdk` 0.18.4 and `@farmslot/agent-runtime` 0.29.4.

## 0.23.4 - 2026-10-18

- Align with `@farmslot/recipe-runner` 0.39.3: full-run recording starts before the first proof node, so a claim proved before the first tap is recorded. Also moves to `@farmslot/adapter-sdk` 0.18.3 and `@farmslot/agent-runtime` 0.29.3.

## 0.23.3 - 2026-10-18

- Align with `@farmslot/agent-runtime` 0.29.2: a QA task's acceptance ledger now keeps every case package's verdicts, merged by criterion, instead of only the last case's. Also moves to `@farmslot/protocol` 0.55.0, `@farmslot/adapter-sdk` 0.18.2 and `@farmslot/recipe-runner` 0.39.2.

## 0.23.2 - 2026-10-17

- Align with `@farmslot/recipe-runner` 0.39.1, whose network capture summaries redact credential-like path segments.

## 0.23.1 - 2026-10-17

- `checklist mark` refuses an explicit `--checklist` (or the `--signal` given with it) that is not a task-local basename with exit 2 and the mark script's message, before reading either file or running `beforeComplete`. A `start` or numeric step used to exit 1.
- `logs` names the rejected value in its non-numeric `--events` refusal: `--events must be numeric (got: <value>).`

## 0.23.0 - 2026-10-17

- Pass the task's active repair scope to the engine only for its separate repair recipe; the main task recipe ignores it.
- Export `renderRetainedArtifactsMarkdown` and `validateRecipeArtifactDirectory` from `./harness` so other host CLIs render and validate retained task Markdown with the root CLI's selection and refusals.
- Add `ReviewCommandOptions` hooks (`libraries`, `resolveLibrary`, `defaultDomain`, `domainCommand`, `usage`, `runtime`, `header`, `verdictRule`) and export `ReviewLibrary`, so host CLIs built with `createHarnessCli` route review and domain to the shared handler. A project binding ignores the hooks.
- Review resolves the domain before the runtime, prints one "Domain patterns" heading, names the domain source on stderr in human mode, words setup step 2 through the domain command, and refuses an owned-paths file with an empty domain.
- Add `LogsCommandOptions.announce`, called before a live follow outside `--json`. Logs now report an undetected or unknown adapter and a non-numeric `--events` through the usage envelope, check `--events` before the log file, and word the invalid-source, missing-file, headless and missing-console refusals generically.
- Doctor prints a failing recorder's detail on stderr; `ReadinessViewOptions.journal: false` leaves the command journal out of status.

## 0.22.5 - 2026-10-16

- Align the worker dependency set with parent acceptance inheritance and Protocol 0.53.0.

## 0.22.4 - 2026-10-16

- Align the worker dependency set with Protocol 0.52.0 and default pipeline visual review.

## 0.22.3 - 2026-10-16

- Retain provider tooling workspaces and declared installed dependencies independently of recipe-library roots.

## 0.22.2 - 2026-10-16

- Consume the recipe-runner 0.38.1 still-filename fix throughout the worker dependency set.

## 0.22.1 - 2026-10-16

- Align the worker dependency set with Protocol 0.50.0 and the qualified one-tap visual review readers.

## 0.22.0 - 2026-10-16

- Expose the read-only task Markdown renderer and shared runner revision helper, preserving authored prose, checklists, selected evidence and public-safe provenance.

## 0.21.1 - 2026-10-16

- Align the worker dependency set with Protocol 0.49.0 person-device sessions.

## 0.21.0 - 2026-10-15

- Preserve the selected project in binding errors so task initialization cannot discard runtime or slot selections.

## 0.20.0 - 2026-10-15

- Preserve project-resolved parity reference metadata, missing-reference diagnostics and checklist rules in shared review output.

## 0.19.1 - 2026-10-15

- Preserve hoisted dependencies with retained project, provider and library packages.

## 0.19.0 - 2026-10-15

- Compose shared task, review and quality helpers from project policy while preserving retained task bindings.

## 0.18.5 - 2026-10-15

- Use the operator-wait runtime and protocol dependency set.

## 0.18.4 - 2026-10-15

- Use the plain SDK contracts throughout recipe execution and validate partial runtime plugins without force casts.

## 0.18.3 - 2026-10-15

- Align the published dependency set with protocol 0.47.0 initial resource proof modes.

## 0.18.2 - 2026-10-15

- Use agent-runtime 0.23.1 for native review account preflight and isolated account hooks.

## 0.18.1 - 2026-10-15

- Keep source and review diff identities stable across user Git settings; disable external diff and text conversion.

## 0.18.0 - 2026-10-15

- Accept a contained retained evidenceBaseline through the existing recipe parameter option.

## 0.17.5 - 2026-10-15

- Use the coordinated window screenshot engine dependency closure.

## 0.17.4 - 2026-10-15

- Use agent-runtime 0.22.1 for verified stopped-host recovery while preserving native session journals.

## 0.17.3 - 2026-10-15

- Bind monorepo app recipe runs and calls to checkout-root tasks while preserving app execution and outside-checkout refusal.

## 0.17.2 - 2026-10-15

- Align the installed worker dependency closure with protocol 0.44.0 and provenance-bound branch maintenance.

## 0.17.1 - 2026-10-14

- Keep nested app execution provenance scoped to Git source, so ignored native dependencies do not block recipe runs. Explicit provider, library, runner and helper inputs remain bound.

- Use agent-runtime 0.21.3 for guarded farm review startup.

## 0.17.0 - 2026-10-14

- Skip checkout overlay installation for declared built-in bridges during default run/call healing and doctor repair; keep real verification and report install/cleanup as unnecessary.

## 0.16.3 - 2026-10-14

- Align runtime dependencies with recipe-runner 0.34.1 so installed adapters and recipe hosts use one engine version.
- Verify engine claim transport preserves verdicts and refuses manual proof and local untestable overrides.

## 0.16.2 - 2026-10-14

- Forward the selected provider executable to recipe children in shared run and call commands, preserving wrapper-locked installations.

## 0.16.1 - 2026-10-14

- Use the coordinated recipe release for content-based dependency readiness and engine-owned evidence manifests.

## 0.16.0 - 2026-10-14

- Verify wrapper reruns retain their engine-owned attempt manifests and original media.
- **BREAKING:** Finalize diagnostics, provenance, recovery metadata, observations and reports before the engine validates its immutable evidence package. Closeout helpers on `/harness` now take the engine's artifact-finalization context instead of summary/manifest paths.
- Project task verdicts only when a successful recipe advances the selected attempt.

## 0.15.0 - 2026-10-13

- Put each task-mode recipe run in its own artifact directory, retaining prior attempts and task-level inputs and ledgers. Project execution preserves explicit destinations and readiness defaults, and keeps declared output roots out of product provenance.
- Require an attested source binding for declared providers and recipe libraries.
- Honor explicit checklist targets and resume cleared blockers with the existing start command.

## 0.14.3 - 2026-10-13

- Apply static conformance intent lint to proof planning and execution, including called recipes, before provider effects.

## 0.14.2 - 2026-10-12

- Validate called log-observation parameters before execution using the shared invocation checks.

## 0.14.1 - 2026-10-12

- Preserve an explicit CLI recording opt-out and its reason when passing options to the runtime.

## 0.14.0 - 2026-10-12

- Preserve project log viewers and declared default check invocations in the resolved binding.

- Match local checkout origins written as file URLs or absolute paths during project binding, while refusing a different repository.
- Share validated lifecycle options, cancellation and runtime log access with project hosts; preserve named application-log defaults, the `app` selector, full raw follow and missing-console failures, and retain the latest proof after subsequent lifecycle commands.
- Require executed smoke and cleanup assertions for live conformance, with complete observed HUD intent when capture requires it.
- Forward host recording admission into the shared engine factory while keeping discovery and preflight read-only.

- **BREAKING:** Use the SDK engine and runner-owned capture lifecycle; task ledgers receive derived claims rather than action-success verdicts. Move only the engine factory/options exports and remove replaced framed-recording exports from `/harness` (ADR-062).
- Keep recipe HUD intent on two bounded lines through the shared display policy, with authoring warnings above 80 characters and errors above 120.

## 0.13.0 - 2026-10-11

- Project commands share library resolution across discovery, planning, execution and conformance, preserving provenance and adjacent task recipes. Provider options are validated before factory construction. Managed execution carries cancellation through command and live-action children, awaits provider cancellation/finalization before success and retains invocation and cleanup failure messages, and retains authored teardown, including streaming cleanup actions on a fresh cancellation context. Explicit slot selection requires a pool match before provider import. JSONL progress stays live while errors and completion wait for host closeout; rethrows retain original error codes and recovery details and superseded refusals remain in stderr diagnostics. Execution and overlay-install failures point to configured diagnostics and retained evidence paths. Streaming leaves have one second to finish signal traps before escalation.

## 0.12.0 - 2026-10-11

- Resolve project providers and ordered libraries through one authorized binding and compose the shared SDK engine. Static conformance reports bind checkout and SDK code, runtime and pool selection, recipe inputs and trust; task-local code remains bound inside artifact directories. `run --plan` and conformance require mutation providers to expose read-only `trustedMutation.preflight`; missing support refuses with an upgrade hint. Recipe state stays separate from farm state, and legacy scratch-slot identities remain supported.

- Align Farmslot runtime dependencies with protocol 0.37.0 and recipe-runner 0.28.5 so consumers resolve one copy of each package.

## 0.11.4 - 2026-10-10

- Finalize the framed recorder before the completion HUD draws its result. Keep its partial video and bind the timeline to the final trace; stop using cached session screenshots once the stream reports `stream_stopped`. Reports omit unavailable frame counts and media times instead of showing zero as a measurement.

- Publish with adapter-sdk 0.8.4, agent-runtime 0.17.4, protocol 0.36.0 and recipe-runner 0.28.4 so consumers share one dependency copy.

## 0.11.3 - 2026-10-10

- A node's `cdp_port` template is read with the recipe template grammar, so `{{ params.port }}` (which the runner does not resolve) is an unresolved port instead of the port's value.
- `CAPTURE_INTERRUPTED` is an infra outcome: `run`/`call` emit it with `retryable: true` (`--json` and `--json-stream`). `run` writes report.md for any run whose recording was interrupted, product failures included, and emits its `reportPath`: `Status: evidence incomplete (capture interrupted)` when that is the only failure, an `INCOMPLETE` step and the partial video linked under `## Evidence`; and the acceptance ledger records a criterion its nodes proved as `weak` with the note `evidence incomplete (capture interrupted): …` and the partial video as evidence. A criterion whose proving node failed stays `missing`.
- Publish with adapter-sdk 0.8.3, agent-runtime 0.17.3, protocol 0.35.2 and recipe-runner 0.28.3 so consumers share one copy of each.

## 0.11.2 - 2026-10-09

- An interrupted capture-helper recording fails `run` and `call` as `CAPTURE_INTERRUPTED` (exit 4) with the partial video kept, instead of `APP_LOGIC_FAILURE` with the video deleted. The framed (Extension) recorder publishes the partial video and its timing with `interruption` in the manifest instead of failing with "Missing finalized video completion". When the run has another failed node, that failure is classified as before.
- Publish with adapter-sdk 0.8.2, agent-runtime 0.17.2, protocol 0.35.1 and recipe-runner 0.28.2 so consumers share one copy of each.

## 0.11.1 - 2026-10-09

- `run` and `call` show the automatic HUD for every recipe source and follow `--hud` (on by default, off with `--hud hide`). An untrusted or inherited source (`FARMSLOT_RECIPE_SOURCE_TRUST`) used to run without it, and `call` forced it off for every call, `--hud show` included. A platform whose `run.autoHud()` returns false still turns it off, and `call app.hud` drives the HUD itself, with no automatic updates. A call's HUD text is its `intent=` input (else a generic "Complete the requested <action> operation"), so pass `intent=` on evidence calls such as `call ui.screenshot`. The HUD is part of the plan an approval covers, so a plan approved before this change, or with another `--hud` setting, must be approved again.
- Publish with adapter-sdk 0.8.1 and recipe-runner 0.28.1 so consumers share one adapter-sdk and one recipe-runner copy.

## 0.11.0 - 2026-10-09

- `createHarnessCli` resolves one context for every public command whose grammar takes `--adapter`, `--platform` or `--target` (status, doctor, launch, run, call and the rest), and for every hidden command (its target and slot; its adapter when it sets `context: 'adapter'`). The adapter comes from, in order: the flag (`--adapter`, `--platform`, or a leading platform target such as `launch ios`), the checkout's runtime context `platform` (binding), the slot slot-config maps the checkout to (its own `platform`, when that names an adapter), a unique detect match, then the new `defaultAdapter` option. The target is `--target`, else the cwd; without `--target`, the binding, the slot and detection read the cwd's Git top level, so a subdirectory of a checkout resolves. The slot is slot-config's match (pool directory from the new `slotPoolDir` option, else FARMSLOT_POOL_DIR, else `$FARMSLOT_ROOT/pool`, else `~/farmslot-node/pool` when it exists, reported as `slot-config (~/farmslot-node/pool)`; a pool directory that exists but does not read fails the command), else the runtime context's `slotId` (the pool's slot keeps its identity beside an owned runtime context; only an explicit `--runtime-dir` runtime that names another `slotId` becomes the slot, source `binding`); with no pool directory it is reported as `{ value: null, source: 'none', detail: 'no-pool-dir' }` (`slot unknown (no pool dir)` in the human line), and when the pool maps no slot to the checkout as `{ value: null, source: 'none', detail: 'not-in-pool', poolDir }` (`slot unknown (not in ~/farmslot-node/pool)`). Approvals (`--approve-plan`, mainnet and funding flags) are never inferred. Requires `@farmslot/protocol` with `./node/slot-by-repo`: cut protocol first and re-pin the dependents.
  - The binding is the runtime context the commands read (RECIPE_RUNTIME_CONTEXT, else `<checkout>/<runtime dir>/agentic-runtime.json`), with an explicit `--runtime-dir` applied before it is read. A context binds only when its `repoRoot` is the target's Git top level (real paths), so a subdirectory of the bound checkout binds and a clone nested inside it does not. A context whose `repoRoot` is another checkout (an inherited RECIPE_RUNTIME_CONTEXT), or one without `repoRoot` outside the target, binds no adapter or slot; the context reports it as `ignoredBinding` (`path`, `repoRoot`) and the human line as `binding ignored (belongs to <root>)`.
  - Slot ports reach a command's adapter through the environment it already reads, never through its argv (the command gets exactly what was typed). For each generic port a command's grammar takes (`--cdp-port`, `--watcher-port`), when no spelling of it was typed (the option or a declared alias: `--port`, `--metro-port` for the watcher port; or any of them after `--`, where a leaf reads its own arguments) and no environment name for it holds a port, `createHarnessCli` sets `RECIPE_CDP_PORT`/`CDP_PORT`, or `RECIPE_WATCHER_PORT`/`WATCHER_PORT`/`METRO_PORT` plus each registered adapter's `devServer.portEnv`, for the invocation only (children the command spawns inherit them; `process.env` is restored exactly after dispatch, even when the command throws). Invocations of `main()` in one process run one at a time, since each sets the process-wide context and port environment; a `main()` called from inside a running command rejects at once (run the nested command as a child process) instead of waiting for itself. The port comes from the owned runtime context first (`cdpPort`; `devServerPort`, `watcherPort`, `metroPort`), then the pool slot (`cdp_port`; the dev-server `port`), so an explicit `--runtime-dir` scratch runtime fills its own ports. A typed flag, alias or passthrough port always outranks the environment in the adapters. An ignored binding fills nothing. `context.ports` (`cdp`, `watcher`) reports each: `{ source: 'flag', value? }` (no value when two spellings disagree), `{ source: 'env', value, filled: false }`, or `{ source: 'slot', value, filled: true, via: 'env', names }` (`names`: the variables set; with `invalidEnv` when a non-port value such as `RECIPE_WATCHER_PORT=abc` was replaced); the human line shows `ports cdp 9541 (slot), watcher 9400 (env, not filled)`. Adapter-specific ports stay in `context.slot.ports` for the adapter to read through `harnessContext()`. Exports `contextPorts`.
  - `--help` invocations, and hidden commands that set the new `context: 'adapter'` (shell completion), resolve the adapter too, so `call <action> --help` and completion see the checkout's adapter without `--adapter`; a tie never refuses them (they get no adapter), and they print no context line and get no filled port. Other hidden commands resolve the target and slot only and load only the plugin their flags select.
  - The `status --task` view shows the runtime context's slot and ports only when it belongs to the checkout (`runtimeContextOwned`, exported); an inherited RECIPE_RUNTIME_CONTEXT of another checkout shows nothing.
  - `status --task` and `--watch` resolve the target and slot only: no adapter is detected, refused as ambiguous or loaded. A leading platform target is read with the command's grammar (`contractPositionals`), so `launch --json android` and `launch android --json` resolve alike.
  - Detection matches the built-ins by their `detect` and the plugins the operator's libraries declare by their recipe-library.json `detect`, without importing any plugin. Only the winner is loaded, adopted and passed to `afterAdapterLoad`; a losing candidate is never imported or bound.
  - Any remote match beats any file match, and an adapter beats one it extends. More than one match left stops the command with `ADAPTER_AMBIGUOUS` (`AdapterAmbiguousError`, a `CliError`), exit 2, also when a command meets it detecting a target of its own, and the candidates (adapter, the predicates that matched, the declaring library) in the `--json` and `--json-stream` error (`candidates`) and in the human message. No match keeps the `USAGE` error and its message.
  - When the adapter was not a flag, one line on stderr names each value and its source, e.g. `context: adapter terminal (detected: remote+files), target /work/terminal-1 (cwd), slot mmt-1 (slot-config)`; `--json` and `--json-stream` print none.
  - `--json` envelopes from `status` (its task views included), `doctor`, `run`, `call`, `actions`, `run --list`/`--describe`, `call --list` and the shared usage error (`usageOut`) carry the resolved `context` (`adapter`, `target`, `slot`, each with `value`, `source` and `detail`). `launch`'s own envelope is the platform's and is unchanged.
  - Exports `resolveHarnessContext`, `formatHarnessContext`, `harnessContext`, `harnessContextField`, `contextAdapter`, `contractPositionals`, `setHarnessContext`, `declaredAdapters`, `detectAdapterMatch`, `pickDetected`, `AdapterAmbiguousError` and the `HarnessContext`, `ContextSource`, `DetectMatch`, `AdapterCandidate`, `DeclaredDetect`, `DetectEntry` and `ResolveHarnessContextOptions` types.
- `status`, `doctor`, `prepare`, the overlay commands, `resolveAdapter`, `resolveFlagsAdapter` and `task init` take an adapter no flag names from the resolved context (`contextAdapter(target)`) instead of detecting it themselves. Inside `createHarnessCli` every public command that takes those options and every hidden command has a resolved context (a `--help` invocation or a hidden command with `context: 'adapter'` gets no adapter on a tie instead of a refusal). A host that calls a handler outside `createHarnessCli` passes a flag or records a context first (`setHarnessContext(await resolveHarnessContext({ tokens }))`).
- `detectAdapter(target, declared?)` is the unique match over the registered adapters and the given plugin declarations (matched by their declared `detect`), so two matches in one pass throw `AdapterAmbiguousError` instead of the first registered winning.
- `handleStatus` takes `--adapter` and `--platform` before the context, like `doctor`. A host adds them to its `status` grammar.
- Publish with adapter-sdk 0.8.0, agent-runtime 0.17.1, protocol 0.35.0 and recipe-runner 0.28.0.

## 0.10.1 - 2026-10-09

- Fix: a timed-out leaf no longer crashes the harness with `kill EPERM` when `spawnScriptStreaming` signals its process group again after SIGKILLing it. On macOS a group whose only members are killed processes not yet reaped answers `EPERM` instead of `ESRCH`; that `EPERM` now counts as the group being gone once the group has been SIGKILLed or the leaf has exited. Any other `EPERM` still throws.
- Publish with adapter-sdk 0.7.2, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.27.1.

## 0.10.0 - 2026-10-08

- `prepare --json-stream` and `doctor --fix --json-stream`: stdout is NDJSON, a `stage` event per stage line (a step's own stages arrive under it with `child`, the child's line), then `complete`. `prepare` completes with `ready`, `recordPath` and each step's status and duration; `doctor --fix` with `fixed`, `failed`, `ready`, `nextActions` and the error when it fails. Anything else either command prints goes to stderr. `doctor --json-stream` without `--fix` is a usage error that points to `doctor --json`. `--json` output is unchanged.
- **BREAKING:** `redactCommandArgs` no longer treats `--arg` specially: `call` takes action inputs as bare `key=value` pairs only, and a bare pair gets the same assignment redaction (plus URL redaction) a `--arg` value got; an inline `--option=value` gets it too.
- **BREAKING:** `call` takes its action inputs as `key=value` only (`--arg`/`--arg=…` is refused: `--arg was removed; pass the input as key=value`, exit 2; an inline `--flag=value` is always an option, so `call`'s inline `--record-video=<mode>` is refused on an adapter that cannot record, like the bare flag), and writes its artifacts by `run`'s rule: `--artifacts-dir`, else `<task>/artifacts/calls/<action>-<uuid>` inside a task (`RECIPE_TASK_DIR`/`FARMSLOT_TASK_DIR`, which must be inside the checkout), else `temp/recipe/calls/<action>-<uuid>`. `call <action> --help` and `actions --action` no longer mention `--arg`.
- **BREAKING:** remove `resolveRecipeParamValue` (needs the `@farmslot/recipe-runner` release that adds `lenient`; a recipe-cli cut must not pin recipe-runner 0.26.0). Static validation resolves parameters with `@farmslot/recipe-runner`'s `resolveRecipeValue(value, params, undefined, { lenient: true })`, which keeps the same semantics: only an exact reference to a parameter that exists resolves; anything else stays as written.
- Add `countRecipeNodes(recipe)`: a recipe's node count, from a v1 node graph (a `call` node counts once) or the arrays older recipes kept (`nodes`, `steps`, `workflow.<phase>[]`); undefined when the document has none of these.
- `run` lists evidence an action produced through a fallback provider (artifact `metadata.fallbackFrom`, with an optional `metadata.fallbackReason`): `fallbacks` (`path`, `label`, `fallbackFrom`, `fallbackReason`) in `--json` and in the `--json-stream` completion event, and a marked artifact line in human output, on a failed run too, so an evidence gate need not read artifact metadata.
- Publish with adapter-sdk 0.7.1, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.27.0.

## 0.9.0 - 2026-10-08

- **BREAKING:** remove `adapterPortFlags`. `run` and `call` take the dev-server port from `--watcher-port` only.
- `run` (its `--plan` included) and `call` apply `--runtime-dir` (as `RECIPE_RUNTIME_DIR`) before the slot resolves, like `doctor`.
- `call` no longer passes its command line to `trustedMutation.load` (it gets `cli: {}`), so a funding flag never binds a mutation to a call: funded mutations run through `run`, bound to the reviewed recipe.
- `launch`, `prepare` and `doctor --fix` show setup stages on stderr, e.g. `[2/5] metro: bundling 61% (4,210/6,900 modules), 1m42s`, with a line at least every 15 s while the command is otherwise quiet and `no progress for 1m00s, still on #onboarding/welcome` once its progress has not changed for 60 s (`RECIPE_STAGE_STALL_NOTICE_MS`). This is feedback only: no new time limits or failure codes, and stdout and `--json` documents are unchanged. `launch` is one stage around the adapter (`[1/1] launch: running, 30s`), so every adapter shows a heartbeat; it stays quiet while the adapter's own stages speak. `prepare` shows each step as a stage with the step's own stages under it (`[3/5] launch --verify › [2/5] metro: …`); when stdout and stderr share a terminal, its step list shows the latest one on the running row instead. `doctor --fix` shows one stage per fix. `--json-stream` gains a `stage` event (`stage`, `index`, `total`, `status`, `elapsedMs`, the progress fields, and `stalledMs` on a no-progress event). Exports `createStageReporter`, `formatElapsed` and `stageProgressText` for host commands.
- Add the readiness and task commands to `@farmslot/recipe-cli/harness`, moved from mm-harness. Each takes the host's product parts as options; the platform parts come from the new adapter-sdk `readiness` member.
  - `handleDoctor(parsed, { manifest, report, fix, advisory, checkoutView, featureFlags, previewDevice, orphanDevServers })`: the shared `manifest` and `runtime` checks, the platform's static, live and `doctor()` checks, the loaded plugins, runtime status, devices (one live probe), leaked dev servers, capture-helper health, and `next`. `--expect-live` is an exit-coded liveness gate, `--print-ready` prints only the platform's `readiness.readyIndicator` for Farmslot's `health_check` (a live platform without one prints `not-ready` on stderr and exits 1), and `--fix` runs the platform's `fixes`, ensures the overlay, then the host's `fix.repair`, and lists the host's next steps first.
  - `createDoctorReport`, `requiredDoctorCheckSummary`, `runnerProvenance` and `runnerInstallKind`: the report checks the host package name against `HarnessHost.packageName`, reads `<PREFIX>_INVOKED_AS`, and carries `recipeCliVersion`. A host report field named like a report or doctor envelope key (`status`, `checks`, `runner`, `ready`, `devices`, …) is refused.
  - `handleStatus(parsed, { checkoutView, featureFlags, previewDevice })`: the home dashboard (`--json`, `--fast`, `--all-devices`), and `--watch`/`--task`, the read-only task view (`collectTaskView`, `findTaskDir`, `renderTaskView`, `renderAcceptanceLines`, `runStatusWatch`, `handleStatusTaskView`, `changedLines`, `formatDuration`, `CHECKLIST_LABEL_LIMIT`, `TASK_SILENT_AFTER_MS` and the `TaskView` types). `renderFeatureFlagLine` prints the host's feature-flag report line.
  - `handlePrepare(argv, { usage, steps, launchHint, deviceTarget, clearMetroOnly, forward, provenance })`: doctor --fix, status, launch and the host's steps, then verify, written as the protocol readiness record (`sandbox.json`) with `prepare/progress.json` (`PREPARE_PROGRESS_ARTIFACT`) while it runs. A headless platform records launch and the host steps as skipped.
  - `handleTaskInit(argv, { surface })`, `handleExecutionTemplate(argv)`, `handleChecklist(argv, { closeout, stepGates, beforeComplete })` and `handleRecipeQuality(argv, { subcommands, subcommandOptions, missingAction, usageNote })`: the host's entries to agent-runtime's task directory, template catalog, checklist marks and recipe-quality builder. `checklist closeout` exists only when the host passes `closeout`.
- `composeAdapter` merges `readiness` member by member: a plugin that extends an adapter and sets one readiness member keeps the parent's others (its checks, live checks, devices, repairs and `prepare`).
- `run`, `run --plan` and `call` refuse `--record-video` on an adapter whose harness surface has no `recording`, before recipe execution (on `call`, the bare `--record-video`/`--record` flag; an inline `--record-video=<mode>` after the action is still read as an action input): `RECORDING_UNSUPPORTED`, exit 2 (the `--json` envelope or human output; `run` also emits NDJSON under `--json-stream`). The next step says to rerun without `--record-video`, or use the adapter's own screenshot action or an adapter that records. It used to fail mid-run as `APP_LOGIC_FAILURE`; a run that still reaches the missing target now fails with `RECORDING_UNSUPPORTED`, exit 4.
- Add `afterAdapterLoad(adapterId)` to `createHarnessCli`. It runs whenever a command selects an adapter, after the loader (a built-in or an undeclared id has no plugin record), before passthrough help, `call <action> --help`, command help and dispatch, for a host check that needs the loaded plugin (mm-harness fences a web-dapp venue policy there). A refusal it throws (`AdapterPluginError`, `RecipeTrustError`, `RecipeResolutionError`) prints like a loader refusal, exit 2; any other error goes to the error mapper.
- Add `explainInvalidChoice` to `validatePublicInvocation`'s options and to `createHarnessCli`. When an option value fails its choices, the host can return its own usage error (for an adapter that lives in a recipe library the operator hasn't added); null keeps `CLI_INVALID_OPTION_VALUE`, byte for byte. The argument type is exported as `InvalidChoice`.
  - `CliUsageError.code` is now `CliUsageErrorCode | (string & {})`, so a host's own code type-checks. A consumer that switches exhaustively on the code with a `never` check needs a default branch; no known consumer does.
- Publish with adapter-sdk 0.7.0, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.26.0.

## 0.8.0 - 2026-10-07

- Bounded healing classifies a failure matching an adapter's `failurePatterns.environment` as `ENVIRONMENT_NOT_READY` (exit 4, the adapter's message and next step) instead of `APP_LOGIC_FAILURE`. `FailureClass` gains `'environment'`.
- Fix `ensureAdapterLoaded` for a built-in adapter when a library entry doesn't parse: a malformed `RECIPE_LIBRARY_PATH` such as `=foo`, an empty entry such as `extra=` from an unset variable, or a bad `--library`. The built-in now runs instead of failing with `RECIPE_LIBRARY_PATH_INVALID`.
  - Its conflict check reads each entry on its own: a malformed entry drops only itself, so a library that resolves and claims the built-in's id still refuses it with `ADAPTER_ID_CONFLICT`, even when a bad entry shares its value (`claims=<lib>:=foo`). `adapterChoices` lists the same entries.
  - An unnamed entry takes its resolved directory's name, as recipe-runner's resolver names it, so `--library .` (or `..`) overrides the `RECIPE_LIBRARY_PATH` entry of that name here too, flag before environment before configured.
  - A plugin id with a bad entry still refuses. `createHarnessCli` prints library refusals (path or manifest, a `RecipeResolutionError`) the way it prints other refusals: the code, message and next step (`--json` envelope, NDJSON under `--json-stream`), exit 2.
- `spawnScriptStreaming` listens for parent signals (`SIGINT`, `SIGTERM`, `SIGHUP`, `SIGQUIT`) before it starts the leaf. A signal that arrived while the leaf was starting used to end the harness and leave the detached leaf running.
- Publish with adapter-sdk 0.6.0, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.26.0.

## 0.7.0 - 2026-10-06

- Add `createHarnessCli({ host, adapters, libraries, commands, help, beforeDispatch, catalog, adopt, configuredLibraries, replacedOptions })` to `@farmslot/recipe-cli/harness`, the generic front door a product harness presets. `main(argv)` returns `{ exitCode, exit }` and `run()` exits with it.
  - It provides the grouped help (the host's intro, groups and footer, the `<PREFIX>_BIN` dev override line and the prepared-slot line), per-command `--help`, `-v/--version`, which prints the host's package version as one line (a host `package.json` without a version is a startup error), and `--version --verbose`, which adds `@farmslot/recipe-cli <version>` (one line when the host is recipe-cli itself).
  - Each public command carries its `contract`, so the command list and the grammar can't drift apart. Hidden commands keep their private grammar.
  - Order per invocation: `beforeDispatch` (unless the command sets `nudge: false`); help for no arguments; `raw` commands; the public grammar; `libraries.hydrate(--target)`; `ensureAdapterLoaded` for the adapter the command selects (`selectedAdapterId`), with the `--library` entries, the host's `configuredLibraries()` and `adopt`, and the environment the operator started the command with (libraries that `libraries.hydrate` adds never load plugins) (a refused plugin, `AdapterPluginError` or the import fence's `RECIPE_SOURCE_INVALID`, prints its code and next step, or the NDJSON `error` and `complete` events under `--json-stream`, exit 2); `--help` after `--` handed to the command; `call <action> --help` through the `catalog`; commander.
  - One error mapper: a command that throws exits with the error's `exitCode` (a `CliError`), else 1. A public command sets `process.exitCode` by default and a hidden one exits at once; `exit` overrides either.
- Add the public command contract to `@farmslot/recipe-cli/harness`: `validatePublicInvocation(argv, commands, { replacedOptions })` returns a stable `CLI_*` usage error naming the host, or null.
  - Option builders: `booleanOption`, `valueOption`, `optionalValueOption`, `contractOptions`. `OptionSpec.choices` can be a function of the tokens after the command, read at validation time (for example `(tokens) => adapterChoices(optionValues(tokens, '--library'))`). `optionValues(tokens, option)` returns every value an option takes before `--`.
  - Command hooks: `bypass` (a sub-grammar another tool checks), `refine` (command rules, given `ContractFailures`) and `missingPositionalAction`.
  - `publicCommandTokens(commands)` lists every name and alias.
- Publish with adapter-sdk 0.5.1, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.26.0.

## 0.6.0 - 2026-10-06

- **BREAKING:** a run plans with a runner that has no trusted mutation. `createRunner` no longer receives the mutation `trustedMutation.load` returned for the runner that computes the plan; only the mutation `authorize` returns reaches a runner. A host whose runner reads `options.trustedMutation` during construction or preflight now sees `undefined` there; move that check to `authorize`, which receives the loaded mutation and the plan.
- `RecipeEngine.trustedMutation` hooks receive the adapter the command resolved (`--adapter`, a `--platform` target, or the detected one): `load` gets an `adapter` field, and `authorize` a third argument `{ adapter }`. Both input types are exported from `@farmslot/recipe-cli/harness` as `TrustedMutationLoadInput` and `TrustedMutationAuthorizeContext`, so a host can gate a mutation on the platform without resolving the adapter again.
  - `authorize`'s third argument is required in the type: a host that calls `engine.trustedMutation.authorize(base, plan)` itself must pass `{ adapter }`. An implementation that declares two parameters still type-checks.
  - `authorize` may return `undefined`: nothing to bind for this plan. The run then keeps the runner it planned with and executes with no trusted mutation, instead of building a second runner.
- `run` with a task dir (`RECIPE_TASK_DIR` / `FARMSLOT_TASK_DIR`) writes the task's acceptance ledger, `artifacts/acceptance-status.json` (ADR-060), from the recipe's `proofTargets`, through agent-runtime's ledger module, the one `farmslot-agent ac` uses. A target is `proven` when every node proving it passed and `missing` when one failed or did not run; `AC1` maps to the handoff's `AC-1`. Evidence is the run's `trace.json` plus the proving nodes' artifacts inside the task dir. `AC1` and `AC-1` targets count as one criterion. The run replaces the verdicts of the criteria it proves and leaves the others as they were. A target the handoff doesn't list is refused with a warning on stderr; the run's result and JSON output are unchanged.
- Static validation (`run --plan`, `validateRunRecipeStatic`) warns on two `command` node patterns whose exit code cannot prove the claim: output piped into `tail` or `head` (`recipe.command_pipe_masks_exit`; the shell reports tail's exit code, so a failing command passes), and a test command with no `assert_output` on it (`recipe.test_command_exit_code_only`; `jest -t` exits 0 when no test matches). `validateCommandNodes` is exported from `@farmslot/recipe-cli/harness`.
- Add adapter plugins to `@farmslot/recipe-cli/harness`: `ensureAdapterLoaded(id, { libraries, adopt })` loads an adapter a recipe library declares in `recipe-library.json` `adapters` when a command selects it, composes it on the adapter it `extends` (`composeAdapter`: the child's members replace the parent's; manifests, in-code action implementations and doctor checks append) and registers it with the host's adapters. `adapterChoices(libraries)` lists every id `--adapter` accepts without importing anything. A refused plugin throws `AdapterPluginError` with `ADAPTER_SDK_UNSUPPORTED`, `ADAPTER_PLUGIN_INVALID`, `ADAPTER_PLUGIN_LOAD_FAILED`, `ADAPTER_ID_CONFLICT` or `ADAPTER_EXTENDS_UNKNOWN`; `adapterSelectionFailureOut` prints it, or the library reader's `RECIPE_SOURCE_INVALID`, as the `--json` envelope.
  - Plugins load only from the operator's libraries: `--library` entries, then the `RECIPE_LIBRARY_PATH` entries they don't rename (else the personal library), then the libraries the host passes as `configured`; never from a task-local library. A host that extends `RECIPE_LIBRARY_PATH` with libraries it discovers passes the operator's environment as `env` to both `adapterChoices` and `ensureAdapterLoaded`.
  - A plugin may import from disk only the files its digest covers (its module's directory and the library's `actions/`): a `module.registerHooks` resolve hook refuses any other file with `RECIPE_SOURCE_INVALID`, while the plugin loads and while it runs. Plugin code is the module's directory plus the `actions/` files it reaches; an `actions/` file the host imports by itself isn't fenced. `node:` builtins are allowed, and a bare package resolves from the host's install (`HarnessHost.packageRoot`), never from the library's location; a package the host doesn't install, or one in a `node_modules` beside or above the library that isn't on the host's own lookup chain, is refused (a library in the host's project imports the host's packages). Loading a plugin needs Node.js 22.15 or later (`ADAPTER_PLUGIN_LOAD_FAILED` otherwise).
  - `adapterPlugin(id)` and `loadedAdapterPlugins()` describe each loaded plugin (`LoadedAdapterPlugin`: library, root, module, `extends`, and a `digest` over its library, the files under its module's directory and its parent plugin's digest), so a host can bind the actions the plugin ships in code to what a recipe approves. `adapterPluginChecks()` gives `doctor` one check per loaded plugin naming its library and digest.
  - Live action scripts follow the adapter's `extends` chain: every file of an adapter that extends another (`<actions>/<child>/<family>/<name>.mjs`, its short name, its `<family>.mjs` dispatcher) comes before any of its parent's within each actions root, and the adapter at the top of the chain keeps a built-in's order with `shared/`. Built-in adapters, which extend nothing, try exactly the files they did before, in the same order. Recipe variants don't follow `extends`.
  - `selectedAdapterId(tokens)` is the adapter a command selects, the way commands resolve it: the last `--adapter`, else the adapter of the last `--platform`. `declaredAdapterIds(sources)` reads the ids libraries declare without importing anything.
- Export `resolveTsxBin(tsxCandidates, projectRoot)` from `@farmslot/recipe-cli/harness`, the tsx lookup live adapter scripts run under (`TSX_BIN`, the checkout's tsx, the host package's tsx, the caller's candidates), so a host's readiness check can ask the same question.
- **BREAKING:** `runRecipe` and `preflightRecipe` no longer activate the run environment themselves; call them inside an `activateRecipeRuntimeEnvironment` scope.
- `run` and `call` open one `activateRecipeRuntimeEnvironment` scope around preflight, the platform's `runtimeCheck`, the observers and the execution. All of them see the same ports (the slot's, then `--cdp-port`/`--watcher-port`) and the platform's run environment, and the scope restores the environment on every exit. Network and performance observers keep a copy of that environment taken as they start.
- Publish with adapter-sdk 0.5.0, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.25.0.

## 0.5.0 - 2026-10-05

- Add `run` and `call` to `@farmslot/recipe-cli/harness`, moved from mm-harness: `handleRun(argv, options)`, `handleCall(argv, options)` and `handleCallHelp(argv, genericHelp, { catalog })`. The host passes a `RecipeEngine` (`RecipeCatalog`: its bundled library, action manifest resolver and validator, and bundled action risk; plus `createRunner`, an optional `trustedMutation` loaded from the command line and bound to the run's plan, the `console` classifier and `runnerIncludes`), and per command `targetDevice`, the `run --plan` host steps and launch wording, and `exampleAction`. `run --list`, `run <recipe> --describe` and `call --list` read the catalog themselves. Messages name the host (`<name> call`, `<product>-checkout`).
  - the engine door: `runRecipe`, `preflightRecipe`, `activateRecipeRuntimeEnvironment` (sets every registered adapter's `devServer.portEnv` from `--watcher-port`), bounded healing and heal-bound envelopes;
  - the recipe library: `resolveLibrarySources`, `listRunnableRecipes`, `describeRunnableRecipe`, `runnableLibraryRecipes`;
  - static validation: `validateRunRecipeStatic`, `validateActionInputs` (each adapter's `actions.inputFindings` on every node), `resolveRecipeParamValue`;
  - `describeManifestActions`, the action catalog entries a host reads for its own action views;
  - network observation through the adapter's `observation.network`: the automatic whole-run capture (off with the host's `AUTO_NETWORK_CAPTURE=0`) and `runNetworkCaptureAction` for `app.network_capture`.
- Add `actions` to `@farmslot/recipe-cli/harness`, moved from mm-harness: `handleActions(parsed, { catalog })` lists, searches (`[query]`), filters (`--category`, `--categories`), describes (`--action`) and dumps (`--raw`) the adapter's actions, and `--matrix` compares them across the registered adapters. `actions`, `run --list`, `call --list` and `run <recipe> --describe` share one discovery module and one catalog renderer.
  - The matrix has one column per registered adapter, in registration order (its JSON `adapters`, the human header and column widths), and a capability no adapter declares reads `across <Adapter>, …, or <Adapter>` from the registry instead of a fixed list.
  - `actions --action <name>` (one match, human output) and `call <action> --help` print the same action detail: the call form, description, source and adapter, risk, result cases, typed fields, up to two example calls, and the first example as a runnable call with its recipe node. The example calls carry only the action's fields (no `next`, `cases` or other graph keys), shell-quoted, under the short name when it is unambiguous. JSON output is unchanged.
- Publish with adapter-sdk 0.4.0, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.24.0.

## 0.4.1 - 2026-10-05

- Publish with adapter-sdk 0.3.1, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.24.0 so consumers share one recipe-runner copy.

## 0.4.0 - 2026-10-05

- Add run evidence to `@farmslot/recipe-cli/harness`, moved from mm-harness and driven through the registered adapters and the host identity:
  - execution provenance (`captureExecutionProvenance` with `runnerIncludes`, `executionProvenanceDrift`, `writeExecutionProvenance`, `ProvenanceDriftError`); the runner root defaults to the host package root;
  - the framed recorder (`startRecipeRecording`, `stopRecipeRecording`, `captureActiveRecipeRecordingSnapshot`), `createRecordingTargetProvider` and the capture-helper capability checks;
  - run diagnostics (`beginRunDiagnostics`, `finishRunDiagnostics`, `collectRunDiagnostics`, `verifyConsoleCapture`, `readRunDiagnosticsDocument`, `formatRunDiagnosticsForHuman`), with the console rules injected as a `ConsoleClassifier`;
  - the run report and provenance (`writeRunReport`, `indexProductProvenanceArtifact`, `executedBrowser`, `recipeCdpPorts`);
  - live adapter scripts (`prepareLiveAdapterScript`, `runLiveAdapterScript`, `resolveLiveAdapter`, `liveAdapterProcessTimeoutMs`), with the action `namespace`, input `contextExtras` and extra `tsxCandidates` per call;
  - run options (`recipeRunOptionsFromCli`), recipe trust input and failures (`explicitRecipeTrustOptions`, `recipeTrustFailure`), behavioral proof checks (`validateRuntimeProof`, `validateRuntimeProofPlan`) and `closest`.
- **BREAKING:** the host identity requires `recipeEnvPrefix`, the prefix of the variables recipe processes and library actions read (`recipeEnvName('ADAPTER_INPUT')`); `farmslot-recipe` uses `RECIPE`.
- Add `adapterPortFlags`: the dev-server port options every registered adapter adds.
- Depend on `esbuild` 0.28.1 and `es-module-lexer` 2.3.1, pinned exactly (live adapter bundling): the bundler's patch version changes prepared bytes and so every approved `sourceDigest`.
- Publish with adapter-sdk 0.3.0, agent-runtime 0.17.0, protocol 0.34.0 and recipe-runner 0.23.0.

## 0.3.0 - 2026-10-04

- Add the lifecycle commands to `@farmslot/recipe-cli/harness`, moved from mm-harness and driven through `@farmslot/adapter-sdk` adapters the host registers (`configureHarnessAdapters`): `handleLaunch`, `handleReload`, `handleStop` (with a `companions` hook for host processes), `handleLast`, and `handleHarness` for `install`/`verify`/`cleanup` (with `usage` and `install`-variant hooks). They come with their shared modules: adapter detection and resolution (`detectAdapter`, `adapterForPlatform`, `resolveAdapter`, `assertAdapter`), option parsing (`parseArgs`, `parseFlags`, `CliError`), leaf spawning (`spawnScript`, `spawnScriptStreaming`, `spawnInherit`), teaching errors (`usageOut`, `checkoutBusyOut`, `EXIT`) and bounded healing (`parseHeal`, `ensureOverlay`, `classifyFailure`, `checkHealBounds`). Platform policy comes from the adapters (`detect`, `targets`, `flags`, `failurePatterns`), and names from the host (new `product` field, required).
- Add `@farmslot/recipe-cli/harness`, the generic support a harness CLI runs its commands on: the host identity (`configureHarnessHost`: name, env prefix, package, executable, journaled commands), runtime paths (`recipeRuntimeDir`, `recipeRuntimePath`, `recipeHarnessRoot`, `recipeHarnessPath`, `harnessExecutable`), the resumability journal (`withCommandJournal`, `readCommandJournal`, argument redaction), the checkout lock (`acquireCheckoutLock`, `trackCheckoutChild`), `JsonStreamWriter`, colour helpers, contained artifact writes, Git library provenance and shell-leaf invocation. Moved from mm-harness; a product preset keeps its own env names (`MM_HARNESS_*`) through the host identity.
- Publish with protocol 0.34.0, recipe-runner 0.23.0, agent-runtime 0.17.0 and adapter-sdk 0.2.0 (agent-runtime and adapter-sdk are new dependencies of the harness support).

## 0.2.0 - 2026-10-04

- Depend on `@farmslot/recipe-runner` (renamed from `@farmslot/recipe-harness`).
- Publish with protocol 0.34.0 and recipe-runner 0.23.0.

## 0.1.2 - 2026-10-04

- Export the action catalog helpers a host CLI needs on top of its own action manifest: `actionCategory`, `fuzzyResolveActions`, `shortActionNames`, `searchActions`, `findRelatedActions`, `summarizeActionCategories`, `actionCapabilityMatrix`, `resolveActionCapabilityRefusal` and `missingActionCapabilities`. `search` ranks with the same scorer, so its results are unchanged.

## 0.1.1 - 2026-10-03

- Publish with recipe-harness 0.22.1 so `require('@farmslot/recipe-cli')` works from CommonJS.

## 0.1.0 - 2026-10-02

- Add the `farmslot-recipe` front door, moved from `@farmslot/recipe-harness`: `run` and `validate` as before, plus library-wide discovery with stable `--json` envelopes. `actions`, `list`, `describe`, `explain`, `search`, `template` and `completions` resolve every library on `RECIPE_LIBRARY_PATH` and `--library`, show precedence, shadows, namespaced `<library>.<ref>` ids and library digests, and work for a library with no platform adapter. Discovery and `run` resolve refs, platform aliases and ids identically; every failure prints the `--json` error envelope, and usage errors (malformed `--library` included) exit 2. `search` finds shadowed recipes by id, `explain --strict` exits 3 on gaps, and each command loads a library set once per platform.
- `assessRecipe` accepts any `RecipeReadinessView` (`{ resolution, manifest }`), so a host can judge readiness on its own single-platform resolution against the manifest its runner executes. `buildDiscoveryIndex` vouches only for the `packageVersions` the host passes, so a library's `requires` gives discovery and the host's `run` the same answer; `farmslot-recipe` still vouches for itself.
- Export `assessRecipe` so host CLIs can judge any resolved recipe, a qualified alias included, with the same readiness rule as `list`.
- `search` without `--platform` finds shadowed platform-only recipes by their `<library>.<ref>` id, listing each id once.
- Publish with protocol 0.34.0 and recipe-harness 0.22.0 so consumers share one protocol and runtime.
