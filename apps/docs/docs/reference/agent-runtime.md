---
# GENERATED from docs/reference/agent-runtime.md; edit that source, then run generate:contracts.
title: 'Agent Runtime'
---

`@farmslot/agent-runtime` is the reusable task lifecycle layer for Farmslot-compatible agent runs. It can be used by full Farmslot dispatch, a project harness, or a skills-only workflow without Command Center, gateway, pools, or slots.

## Boundary

| Package                   | Owns                                                                                                                                                      |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@farmslot/protocol`      | Pure contracts, types, validators, and shared constants.                                                                                                  |
| `@farmslot/recipe-runner` | Recipe graph execution and recipe artifact package writing.                                                                                               |
| `@farmslot/agent-runtime` | Task-local marking, `SIGNAL.json`, checklist timing, worker terminal contract resolution, closeout artifact checks, and recipe-quality artifact building. |
| `@farmslot/skills`        | Agent instructions and installer behavior; legacy runtime paths are shims.                                                                                |

## Native host cleanup recovery

[ADR-057 Amendment 1](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-1-reconcile-stopped-native-hosts-2026-10-15)
owns recovery of a stopped host whose cleanup marker remains unresolved.

- The supervisor MUST hold the existing exclusive startup claim before checking
  or reclaiming an old host lock. A live supervisor or host MUST block recovery.
- An unresolved marker MUST identify the recorded host. Existing observations MUST
  identify its processes/groups. Recovery MUST obtain a successful fresh OS census and verify
  that the failed host's recorded processes and groups are stopped. Failed probes
  remain unknown. Live supervisor or host PIDs retain the existing startup refusal.
- If the first census failed before the host recorded any session, missing or empty
  observations MAY be quarantined after fresh and independent checks prove its
  supervisor, host and process group stopped. Every historical journal MUST still
  be complete, terminal and confirmed stopped. A journal from that unobserved host
  MUST refuse this fallback. Archive the original marker and verification facts in
  `cleanup-quarantine/` before reclaiming ownership; preserve all journal bytes.
- Every retained session journal MUST be complete and readable. Its latest state
  MUST be closed or failed, its process stop confirmed, and its runner group absent.
  Recorded detached descendants and their groups MUST also be absent.
  Malformed or torn records MUST refuse recovery, and so MUST active or unconfirmed
  records except as below.
- A session whose recorded runner belongs to the failed host MAY still be active or
  unconfirmed, because that host stopped before its cleanup could record the stop.
  Its runner, runner group and recorded descendants MUST then pass the same fresh
  absence checks. Recovery leaves the journal unchanged; the new host marks it failed.
- Journal process observations MUST come from the failed host's latest session
  generations, using the normal journal process projection. Older confirmed stops
  MUST NOT block because an unrelated process reused a historical PID. A different
  OS birth identity proves process reuse; a different living group leader proves
  group reuse. Orphaned groups and unreadable identities MUST remain blocked.
- Before reclaiming the host lock, the runtime MUST durably archive the original
  cleanup marker, journal hashes and verification facts under `cleanup-recoveries/`.
  It MUST preserve journal bytes, session/native IDs, generations, command outcomes,
  pending requests, owner/account bindings and run links. It MUST NOT signal a
  process, reset state, resume a runner or resend a command.
- A shared observer census that is slow, exceeds its 30-second deadline or has its
  `ps` killed MUST NOT fail its observers or stop the host
  ([ADR-057 Amendment 3](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-3-a-slow-process-census-does-not-stop-the-native-host-2026-10-20)).
  Observers keep their last observation, the interval backs off from 1 second to
  at most 30 seconds until a quick answer resets it, and `host.log` records the
  degradation and the recovery. Scans MUST NOT overlap.
- A `ps` that reports an error MUST fail every observer of that census at once,
  which stops the host when the observer is its supervisor. An observer's own
  failure fails only that observer.
- Session launch, runner stop, cleanup and startup recovery MUST read their own
  census with a 5-second timeout and MUST NOT rely on the last observation. A
  cleanup that cannot read one stays `unknown`.

### Public surface

Retry the existing native RPC with the same owner and execution node. The gateway
and node use `@farmslot/agent-runtime`'s existing `NativeSessionClient` startup;
the supervisor and shared process census own reconciliation. There is no new CLI
flag, RPC or harness configuration. A consuming runtime upgrade is required.

## Native reviewer completion turn

[ADR-057 Amendment 4](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-4-one-completion-turn-for-an-unfinished-native-reviewer-2026-10-23)
owns this completion policy, accepted after paired policy review on 2026-10-23.

- The gateway MUST offer exactly one automatic completion turn when the current
  admitted native command has ended, the reviewer's own current signal is
  nonterminal, and its scoped result passes the existing artifact validator. Both
  completed and failed commands qualify. An interrupted command, pending native
  request, invalid artifact, stale signal or unconfirmed turn ending MUST refuse.
- The gateway MUST persist the completion instruction and stable command identity
  on the existing reviewer context before delivering it. A restart, repeated poll
  or lost acknowledgment MUST reconcile that same reservation and receipt. Neither
  an accepted command nor an uncertain receipt authorizes a second instruction.
- A live idle reviewer MUST receive the instruction through the existing native
  worker control boundary. A stopped process MUST have confirmed cleanup and
  verified saved-conversation resume before delivery. Owner, node, lease, launch
  settings, runner, model, account profile and saved runner session MUST match.
  Resume MAY establish a new native process generation; its ownership checks and
  durable recovery intent MUST still apply. No fresh-conversation fallback is allowed.
- The continuation MUST retain the original review admission, reviewed base/head,
  task, scoped checklist/signal and completed artifacts. It MUST NOT reset checklist
  progress, launch a new review round or repeat the reviewed diff. The instruction
  asks the reviewer to finish the existing checklist and terminal mark.
- After acceptance, monitoring and schema-bound visual-result collection MUST
  use the completion command's verified receipt and generation. The original
  failed command remains failed in history. A successful completion still requires
  a valid terminal signal and all existing result and visual validation.
- If that one continuation ends without a valid terminal signal, the gateway MUST
  fail the attempt with a clear completion-turn reason. The existing inactivity and
  review budgets remain active. Cancellation, pause, supersession, a released lease,
  changed task or foreign slot ownership MUST prevent delivery and adoption.
- Initial launch uncertainty, missing results and invalid terminal artifacts retain
  their current failure/reconciliation behavior. This policy does not authorize
  parsing runner output, changing providers or editing credentials.

### Public surface

The gateway consumes existing native worker send/resume operations and the durable
command journal. Existing reviewer instruction fields carry the reservation. There
is no new public RPC, CLI flag, SDK export, record field or harness setting, and no
runtime package or native-host update is required. WARM/COLD and round accounting
remain governed by ADR-063.

## Task Directory

A runtime-compatible task directory contains:

- `CHECKLIST.md` with `- [ ]` checklist items (the execution checklist) beside `TASK.md`, the task document that holds the ticket and acceptance criteria and is never enumerated (see [Task directory contract](task-directory-contract.md));
- `artifacts/` for reports, learnings, recipe outputs, and evidence;
- `SIGNAL.json`, written by `mark` only;
- optional `inputs/worker-terminal-contract.json` for project-specific terminal requirements;
- `mark`, a task-local executable shim written by `task init` (gateway or `farmslot-agent task init`).

Agents should use the task-local shim:

```bash
./mark start
./mark 1
./mark complete --mark-last
```

Do not hand-write `SIGNAL.json`. The runtime preserves pass-through fields, records checklist timing, verifies terminal artifacts, and writes the terminal status atomically.

## CLI

```bash
farmslot-agent task init <task-dir> --flow <flow> --platform <p> --template <id> --package-templates <catalog> --title "…" [--run-mode <mode>]
farmslot-agent mark <task-dir> complete --mark-last
farmslot-agent mark <task-dir> --checklist TASK.md complete --mark-last
farmslot-agent artifact-check <task-dir> --require-recipe-quality-if-recipe
farmslot-agent recipe-quality build --input recipe-quality-input.json --output artifacts/recipe-quality.json
farmslot-agent contract resolve --flow fix-bug
farmslot-agent ac list
farmslot-agent ac render
```

`mark` takes a task directory, not individual file paths. Its first argument must be an existing directory or it exits with a usage error. It marks `CHECKLIST.md`, falling back to `TASK.md`, and writes `SIGNAL.json` unless a role switch supplies `checklist-target.json`. `--checklist` selects a checklist explicitly and derives its role-scoped signal filename.

## Child checklist units

A checklist step can delegate its work to a child unit: a checklist plus signal
under `subtasks/`, written only by `mark sub` (ADR-060). Farmslot materializes
files and reads signals; it never spawns the child, so who executes the rows —
the same session, a runner sub-agent, a harness script — is outside the contract.

```bash
./mark sub start <id> --step N --from <path|inline:<text>> [--var KEY=VALUE ...] [--sha256 HEX]
./mark sub <id> <rows>                      # n, or a comma list of n and a-b: 2,4-6
./mark sub <id> complete [--report <artifact>] [--mark-last | --rows <rows>]
./mark sub <id> blocked --reason "..."
./mark sub <id> status                      # the child projection as JSON
```

One call marks every row it names, so a long child does not cost one command per row. Rows are
checked before anything is written: an unknown row, a reversed range, a row named twice or a
second positional argument (`sub <id> 2 3`) refuses the call. Rows marked together share one
timestamp, so the per-row durations after the first read as 0 ms. `complete --rows` ticks the
named final rows and completes the unit in the same call.

A parent's terminal mark is refused only by its own open children: a unit registered on another
checklist in the same task directory, such as a parallel or stopped reviewer's `REVIEW.<context>.md`,
is that checklist's proof, not this one's.

`--from` takes a path to a checklist-shaped file (a skill body is the usual one;
see the authoring rule in `@farmslot/skills`) or `inline:<text>`. The source is
rendered with the task's variables, its digest is recorded before rendering and
the written child's after, and a source with no enumerable row, or with numbered
labels that disagree with their positions, is refused. `template:<id>` catalog
resolution is refused: resolving a catalog id needs the project's template
sources, which a task-dir-local engine cannot read, so materialize the template
first and pass its path.

Ownership rules, all enforced by `mark`:

- A step owns one child for the life of the task directory. Registering on a step
  that already has one, or on a checked box, is refused.
- Registration holds `.subtask-registry.lock`, a directory in the task directory
  holding one file named by its owner, while it reads and replaces the registry, so
  reviewer lanes registering at once keep every unit. A refused registration writes
  nothing. Each lock step is one atomic rename or unlink, so a `mark` killed at any
  point leaves either an exited owner's token, which the next waiter clears, or an
  empty lock, which the next registration replaces.
- `--sha256` refuses a source whose text, read once and rendered, has another
  digest; that digest is the one recorded for the unit.
- The child checklist is written after its registry entry and signal, so its
  presence means the unit is registered. A start cut short before that write is
  finished by the same start from the same source.
- While the child is unsettled, `mark N` for that step is refused with a pointer
  to the child. Settled means `complete` or `done`; a `blocked` child is terminal
  for the run yet keeps its step, so the parent still cannot mark past it.
- `sub <id> complete` ticks the parent box and appends the parent timing event a
  normal parent mark would, then a later `mark N` on that step is a no-op.
- `sub <id> blocked` writes the child signal and the parent signal as `blocked`
  with `subtask <id>: <reason>`; the next child step or completion restores
  `running` on both.
- A child has no flow terminal contract: `--report <artifact>` is its only
  artifact rule, and the parent's contract still governs the parent's own
  terminal mark, which is refused while any child is unsettled.

## Acceptance-criteria ledger

[ADR-062](https://github.com/deeeed/farmslot/blob/main/docs/adr/062-recorded-run-evidence.md) owns the sole normal verdict
writer: the recipe engine. A successful selected attempt transfers its schema-2
ledger into `artifacts/acceptance-status.json`; this task-namespace projection is
transport, never an independent reducer or a recorded package. A QA task records
one package per case, so its projection merges case executions by claim id and
each row names its case execution ([QA case ledger](https://github.com/deeeed/farmslot/blob/main/docs/reference/recorded-run-evidence.md#qa-case-ledger)).

`farmslot-agent ac list` reads the registered criteria and verdicts; `ac render`
prints structured coverage. When a recipe exists, the terminal contract still
requires `artifacts/recipe-coverage.md`. Render it through the supplied `ac render`
command; it is a display artifact, never acceptance authority.
`ac set` is removed and refuses without writing.
Non-UI claims use eligible recipe assertions over actual command results or
file/log observations. A manual actor string grants no override authority.

Task-ledger writes and current successful completion reject schema 1. Retained
schema-1 ledgers remain display only, with their original bytes, verdicts and
explicit limitation caption. The shared review model uses the existing run
contract version to reserve Legacy for pre-cutover records; a newer run without
valid engine evidence is Invalid. A video or manifest alone proves no criterion
and supplies no measured timeline. Current readers do not derive AC links from
manifest `covers` or read `recipe-coverage.md` as a coverage fallback.

Successful completion requires every registered criterion to have an engine
verdict, including contracts without an opt-in. For PR follow-ups,
[ADR-062 inherited acceptance](https://github.com/deeeed/farmslot/blob/main/docs/reference/recorded-run-evidence.md#inherited-acceptance-for-pr-completion)
permits a matching provisional parent reference instead of a new task ledger;
gateway completion independently qualifies the original proof. `acceptance.requireFresh`
retains the task-owned requirement. Otherwise, missing ledgers or unreadable
handoffs refuse. Weak or missing engine verdicts refuse unless
`acceptance.allowWeak` is set. No-change and self-review keep their existing
outcome contracts. `acceptance.require` cannot disable successful-completion
enforcement. Schema-2 verdicts are engine-owned. Local commands refuse every
change, including an actor-labelled untestable override. A gateway-generated
`claimReviewGate` contract lets ordinary completion reach human review after the
canonical SDK reader validates and binds the selected package (for a QA case
ledger, each row's case package). Unresolved verdicts
still block approval. A credential-backed person uses `farmslot run gate <runId>
--action mark-untestable --claim <id> --recipe-run <id> --reason <text>`; the gateway
stores the receipt without changing engine or task bytes. Flows without a human
review gate keep their refusal. See [verified claim overrides](https://github.com/deeeed/farmslot/blob/main/docs/reference/recorded-run-evidence.md#verified-claim-overrides).

`artifact-check` validates task closeout files. When recipe artifacts exist, `recipe-quality.json` must satisfy the shared `RecipeQualityArtifact` validator from `@farmslot/protocol`.

`recipe-quality build` lets an agent provide the fields it knows after review — verdict, reasons, findings, suggested deltas, and proof metadata — and receive a complete `artifacts/recipe-quality.json` that passes the protocol validator. Use an input JSON file for nested findings/dimensions and repeated CLI flags for simple cases:

```bash
farmslot-agent recipe-quality build \
  --verdict warn \
  --reason 'Main claim is covered, teardown proof is missing.' \
  --delta 'Add a teardown assertion node.' \
  --proof-mode mixed \
  --output artifacts/recipe-quality.json
```

The builder preserves additive metadata under `extra` while protecting the required protocol fields from being overwritten. Use `--input -` to read compact JSON from stdin. CLI flags override file-provided scalar and array fields; `trainingFields` merge field-by-field so flags can refine proof metadata without dropping project or flow metadata.

## Compatibility

The previous script paths in `@farmslot/skills` and `scripts/quality/` remain compatibility shims for one migration window. New templates should point to `packages/agent-runtime/scripts/*` in the Farmslot monorepo or use `farmslot-agent` when installed as a package.

## Native worker launch

A native worker, dispatched or static-review, starts through its runner's native adapter, as a standalone session does (ADR-057 Amendment 10).

- The gateway's launch names an executable only when the machine's pool configures one for that runner. Otherwise the host uses the adapter's own.
- A native run for a runner without a native adapter is refused before its slot is claimed or prepared.

## Native account default

A native session or worker without `profileId` runs on the node's own login for its runner (ADR-057 Amendment 11). That login lives in the runner's standard directory, the one such a session uses: `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME` when the node sets it, otherwise `~/.claude`, `~/.codex` or `~/.grok`; for Cursor, the home directory. Each runner definition exposes it once as `account.standardDirectory`.

- No registration is needed for it, and clients enable it without reading the profile list.
- A failed profile sample on the node (an unreadable profile file, or a profile removed during the sample) leaves session observation ready; observed profile reads fail with `NATIVE_PROFILES_UNAVAILABLE` until a later sample succeeds.
- `native.profile.add` refuses the standard directory with "This is the node's own login; no profile is needed". It compares canonical paths (`~/` expanded, symlinks resolved), before the existing-profile check.
- Profiles register additional configuration directories only.

### Profiles on every node

`farmslot profile bootstrap --all-nodes` (or `--machine <id>`) registers one Claude and one Codex profile per connected node and prints how to sign in to each on that node.

- `--label`, `--scope`, `--priority` and a repeatable `--runner` set the profile's ID (`<runner>-<label>`), scope, failover order and runner. Running it again keeps existing profiles.
- Farmslot creates the directory with mode `0700`; regular files directly in it are kept at `0600`. A directory the operator named is left as it is.
- `authOverlay` on `native.profile.add` marks a Codex profile that keeps its own login over the node's shared Codex home.
- No credential passes through the command, the gateway or `provider-accounts.json`. The operator signs in with the runner's own command.

### Moving a stopped worker to another account

A worker resume may name an `accountSwitch`: the launch the worker had, and the scope and privacy tier it must stay in. The host refuses it unless the worker is a stopped producing worker, that launch matches the recorded digest, only the account differs, and the target profile has the same scope and an allowed tier.

- Claude and Codex conversations are copied to the target account's directory with mode `0600` when it does not already share them.
- `native.worker.close` accepts `ifFailedCommandId`. The host then closes only between turns, while that failed command is still the worker's last input.
- The session keeps its ID and conversation, starts a new generation, and records `account.switched` with both accounts, the trigger and the cost before the switch.
- Hosts declare `supportsWorkerAccountSwitch`. An older host refuses, and the gateway asks the operator instead.

## Pi and OpenCode native sessions

Pi and OpenCode run natively for chat and workers (ADR-057 Amendment 12).

- OpenCode runs `opencode acp` through the shared ACP adapter. With no model, a session uses the model OpenCode is configured with. At the sandboxed tier, or with none, each tool asks through native approvals. Other tiers keep OpenCode's own permission rules.
- Pi runs `pi --mode rpc`. Pi never asks before a tool, so its sessions report no approvals, as its terminal does. A turn fails only when Pi's last answer is an error, so a retry Pi makes itself can still complete it. Stop clears Pi's queued steering first. A `provider/id` model must match exactly; a bare ID leaves the provider to Pi.
- A Pi profile is an agent directory (`PI_CODING_AGENT_DIR`); an OpenCode profile is a data home (`XDG_DATA_HOME`). Pi reads as signed in while its RPC model list is not empty. OpenCode reads as signed in once its ACP server starts; its login is unconditional and its own free models need no sign-in.

## Managed native reviewer approval policy

The gateway sets the private worker launch `approvalPolicy` to `never` only for the review role. Native Codex applies that policy to both `thread/start` and `thread/resume`. ACP reviewers grant each tool request, and native Claude reviewers launch with `--dangerously-skip-permissions`, so the sandboxed tier no longer constrains Claude reviewers. Codex reviewers keep the run's safety tier and the same sandbox, Git metadata write roots and optional filesystem policy they already had. Producing workers and standalone sessions keep their existing approval defaults.

This optional private field accepts only `never`. It is not a public session parameter. The gateway rederives it on reviewer resume; it does not enter the launch digest, so applying the approved policy does not invalidate retained reviewer sessions. The tier, environment and filesystem grants remain digest-bound. The gateway continues to deny any unexpected approval request, and never grants sandbox escalation.

## In-flight reviewer continuity

**Status:** Accepted under ADR-057 Amendment 6 (approved by the lead 2026-10-24).

A running HUMAN_GATE MUST retain publication-review recovery ownership after its
review-request decision has been consumed. Startup MUST ingest its completed
reviewer or re-arm the existing bounded watcher while that reviewer runs. The
watcher MUST retain attempt freshness, lineage, captured-head and artifact checks;
collecting a relaunch fallback MUST update its existing review rather than leave
older findings authoritative. Existing held/accepted approval priority stays intact.

Reattaching an accepted, still-live native reviewer MUST validate its persisted
slot, task, owner, profile, lease and process generation and monitor that generation.
It MUST NOT rebuild launch configuration or redeliver the task because pool,
project or source settings changed. The existing process retains its original
launch settings and filesystem grants. Unconfirmed launches, stopped processes,
explicit recovery, task transfers and parking restores retain their existing
launch-digest checks.

This gateway-only behavior uses existing native snapshot and command contracts.
It adds no public RPC, field, CLI flag, SDK export or harness configuration and
requires no runtime publication or native-host restart.

## Native session host

Claude saved-session recovery requires sessions started with Claude Code 2.1.265
or newer. Earlier releases have documented native history-loss bugs: [2.1.83
fixed hook progress forking the conversation chain, and 2.1.265 fixed resume after
tool-process interruption](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).
Farmslot leaves those older sessions readable and closeable but disables recovery
with an explicit reason. Updating a binary cannot establish that an older saved
conversation is complete. Start a new session after updating the native runner;
Farmslot neither rewrites its history nor replays previous work to fill gaps.

`@farmslot/agent-runtime/native` exports `NativeSessionClient`. The gateway runner
layer validates registry capabilities and model policy, then calls this client.
Execution nodes can use the same runtime without importing gateway code.

The client starts a detached supervisor and host on demand. The host owns native
stdin; the supervisor stops wrapper groups and observed descendants after host failure.
The native launch wrapper waits for durable PID registration before executing the
installed binary. Closing a session waits for that cleanup to finish.
A gateway or browser disconnect only ends its RPC connection.

Set `FARMSLOT_NATIVE_STATE_DIR` to a stable private directory for each configured
execution profile. The default is `native-sessions` beneath `FARMSLOT_HOME`, or
the `.farmslot/native-sessions` directory under the current user's home when no home override is configured. State directories
require mode 0700 and files use 0600. A hashed socket path under `/tmp` fits macOS
limits. IPC uses a private random bearer token, distinct from provider credentials.
Native authentication environment and configuration stay inherited locally;
the runtime does not serialize them or send them over IPC. Account labels under
one OS user do not provide tenant isolation.

Session journals append events and changed metadata/receipts, fsyncing command
intent before submission. Receipts distinguish pending, unknown, accepted, failed
and completed. `submitted` records a submission attempt; only `accepted` records
native acknowledgement. A lost reply or unknown receipt never triggers a resend.

The host batches text, thinking and tool output deltas up to 16 KiB. It targets 32 ms between
writes, but a busy event loop can delay the timer. It flushes before any other event, state change or
read of their session, and when the host is stopped, so a turn's end, a request, an error and a
close always follow the text before them. A killed host can lose the last batch. Viewers receive
only journaled events. A tool event is journaled without the large raw runner fields of `data`
that repeat its normalized `tool`.

`native.session.cancel` (host method `cancelCommand`; `native.worker.cancelCommand` under
the worker's generation and lease) removes a command still queued for the next turn. The
host persists it as `failed`, never submitted, with outcome `cancelled`, before it replies;
a repeated call returns the same receipt. It refuses a command that was submitted, is
unknown, settled otherwise, or belongs to another generation or worker lease. Removal and
the queue's own submission are each decided synchronously on the host's event loop, so
exactly one wins. Sessions on a host that removes queued commands report
`capabilities.cancelQueued`, except in a pinned worker read the gateway serves for a run
whose worker messages are acceptance sources, where the gateway refuses removal. An older
host refuses the method as unknown
([ADR-057 Amendment 9](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-9-queued-messages-steering-plans-and-per-turn-changes-2026-10-31)).
A send with `delivery: 'steer'` (host method `steer`; `native.worker.steer` under the
worker's lease) adds the message to the running turn when the adapter declares
`capabilities.steer`, the session is `running`, no request is pending and no submission is in
flight; otherwise it is an ordinary send. The intent is journaled before the runner write. The
runner's reply is acceptance, an error reply fails the command without a resend, and a lost reply
(the runner stopped, or the request timed out) stays unknown. The receipt carries `steered: true` and settles with the turn it
joined. Codex steers with `turn/steer` (`expectedTurnId`, the command ID as
`clientUserMessageId`). Claude steers by writing the message to stdin: Claude Code takes it in
at the next tool boundary without stopping the running tool, and acceptance is its replay of
the message. A message that misses the turn runs as the next one and settles with it (adapter
`steerAcceptance: 'consumption'`). Antigravity steers with a second `session/prompt`: `agy acp`
takes it into the running turn, keeps its async subagents running and answers the earlier prompt
with `end_turn`. That answer is acceptance, and the turn ends with the last prompt's reply. A
steer during a turn Antigravity started itself, with no prompt open, waits in the queue. An error
reply returns any queued messages drained into the steer to the queue, behind it. Other
ACP runners do not declare `steer`. A runner that steers only by interrupting queues the message
instead while its async subagents run. `farmslot chat send` steers a
running session that declares `steer` unless `--queue` is given. Interactive `/compact` waits
for the current turn to finish. If replay never confirms a steered message after a turn, the
receipt reports unconfirmed delivery and queued input can continue.
A list row also says how long the session has waited: `turnStartedAt` while a turn runs,
`pendingRequestSince` for the oldest open approval or question, and `queuedInputSince` for the
oldest input still queued. Older hosts omit them. With orchestration enabled, the gateway reads
each host's active standalone waits once a minute, and that host's again when a wait it reported
reaches its limit. A host that does not answer delays only its own stalls. A stall is raised when
an approval or question has waited 5 minutes, queued input 10, or one turn has run 30.
Person admins see `native-stall` in `prPush.list` and receive pushes on registered Companion
devices. Opening the session from a push requires a Companion build that supports native session
links. A stall clears when the wait ends. An unreachable host retains its last stalls until its
owner or node credentials change; after that only a new read can raise them.
`read` accepts `after` and `limit`, returns a cursor and `hasMore`, and exposes the
latest 100 receipts. Older IDs remain deduplicated across process generations;
a missing receipt in a page does not mean the command was never submitted. Consume each page once and
persist its returned cursor. Pending interactions are separate from the event
page. Respond with `request.id`; `nativeId` is evidence, not an input token.
The `approval.resolved` event that ends a pending interaction carries its `request`
and, when this host delivered the response, that `response` (`decision` or
`answers`). A resolution the host did not deliver has no `response`: its decision
is unknown ([ADR-057 Amendment 7](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-7-record-how-an-approval-or-question-was-resolved-2026-10-31)).

Adapters normalize each tool call into `tool.kind`, `tool.command` and `tool.paths`
([ADR-057 Amendment 8](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-8-normalized-tool-kinds-2026-10-31));
`tool.name` keeps the runner's own name. Claude maps `Bash` to `command`, `Read` to
`file-read`, `Edit`, `MultiEdit`, `Write` and `NotebookEdit` to `file-edit`, `Grep` and
`Glob` to `search` (their search root as the path), and `WebFetch` and `WebSearch` to
`web`; any other Claude tool is `other`. Codex maps `commandExecution` to `command`, with
the command line inside the shell Codex wraps it in (`/bin/zsh -lc 'git status'` is
`git status`; anything that is not one quoted word stays as sent), `fileChange` to `file-edit` with its changed paths, `webSearch` to `web`, and any other
item to `other`. ACP maps the tool call's `kind`: `execute` to `command` (with
`rawInput.command`), `read` to `file-read`, `edit`, `delete` and `move` to `file-edit`,
`search` to `search`, `fetch` to `web` and any other value to `other`, with its
`locations` as paths. An ACP update that omits them keeps the call's earlier values, and a
call that never sends a kind has none.

A `plan.updated` event carries the runner's whole plan, which replaces its earlier plan of
the same kind in that turn
([ADR-057 Amendment 9](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-9-queued-messages-steering-plans-and-per-turn-changes-2026-10-31)):
a `checklist` of steps (`pending`, `in-progress` or `completed`, with an optional note) or a
`proposal` in markdown. Codex maps `turn/plan/updated` to a checklist (its `explanation` is
the note) and a completed `plan` item to a proposal, ignoring the item's streamed deltas; it
starts each thread with `tools.update_plan.enabled`, without which the app-server sends no
plan updates. ACP
maps a `plan` update to a checklist, dropping entry `priority`. Claude sends no plans yet.

For a session whose working directory is in a Git working tree and not read-only, the
host checkpoints the working tree before each turn (after journaling its first command,
which follows the previous turn's `turn.changes`, and before the runner write) and after it
([ADR-057 Amendment 9](https://github.com/deeeed/farmslot/blob/main/docs/adr/057-structured-runner-transports.md#amendment-9-queued-messages-steering-plans-and-per-turn-changes-2026-10-31)).
Delivery waits for the previous turn's checkpoint and its own at most 3 s in all; a slower
one is reported unavailable. A checkpoint is a commit built in the session's own index (in
the host's state directory, seeded from the worktree's index and reseeded when that
changes), with `HEAD` as parent and untracked files Git does not ignore (each up to 10 MiB
when first seen), kept under `refs/farmslot/native/<sessionId>/`; the worktree, its index,
`HEAD` and branches are untouched. After the turn the host appends `turn.changes` with both
checkpoints and the changed files (repository-relative paths, line counts, at most 500), or
why they are `unavailable`. `native.session.turn.diff` returns one listed file's diff
between them; a pinned worker reads the event within its lease. A session keeps its last
100 checkpoints and deletes its refs and index at close, also after a failure or a host
restart (a failed deletion is an `error` event; closing again retries); a diff whose
checkpoints are no longer under the session's refs is refused as no longer retained.

`native.session.restoreFiles` puts the files back as they were before a turn, named by the
`sequence` of its `turn.changes` event. That undoes every later change too, edits made by hand
included. The host takes a safety checkpoint first and appends `files.restored`; the same call with
that event's `sequence` undoes the restore. Only files of the working tree change: `HEAD`, the index,
branches and the conversation stay, and the runner is told which files changed with its next message.
A file that the restored state ignores is left alone, even when the turn made Git see it.
It is refused while a turn or subagent runs, while another open session or a working run uses the
checkout, when a file Git ignores is in the way, and when the checkpoint is no longer retained. A new
model or account restarts the runner, which drops the earlier checkpoints. A session that starts in
the checkout meanwhile waits for the restore. When the host stops halfway, the next one still appends
`files.restored`, marked `incomplete`, so that the restore can be undone.

`native.session.create` with a `workspace` starts the chat in a new Git worktree of the repository
its `cwd` is in, on a new `branch` from `base` (the current commit when absent; a remote branch is
fetched first). Worktrees live under `chat-worktrees` in the native state directory, at most 20 of
them, and only while 10 GB of disk stays free. A chat keeps the privacy tier of the folder it came
from. Closing it keeps the worktree. `farmslot fleet worktrees prune --repo <checkout>` removes the clean
ones whose pull request is merged or closed; remove others with `git worktree remove`.

`native.session.work.read` returns everything about the Observable Work unit a session shows: step
notes, times, files and evidence, the question log, the proof with its captured run, and the
worktree's branch, commits ahead, diff size, changed files and HEAD signature. The node that owns
the worktree reads it on demand and writes nothing. Pass a digest from the answer as `artifact` to
preview that piece of evidence. `history` lists the session's newest units, at most 20; pass one's id
as `unitId` to read it instead of the current one.

Each chat session starts with its own `OBSERVABLE_WORK_ROOT`,
`<state>/observable-work/v1/sessions/<sessionId>`, so sessions that share a checkout never show each
other's units. `<state>` is the host's own state directory, also when a named profile gives the runner
another `HOME`. An `OBSERVABLE_WORK_ROOT` in the create request's `env` wins, and its units are not
shown. A session started by an older host keeps reading its worktree's root until it is resumed.

`native.session.subagent.read` returns one bounded page of a subagent the session reported,
found in the session's own journal by its `id`, `<generation>:<id>` or `childSessionId`. An
Antigravity child's `transcript.jsonl` is read only inside the default transcript root and
bound to the child id; a Claude Code child's `subagents/agent-<id>.jsonl` only under the
session's own config directory, its named profile's when it has one. Otherwise the page holds
what the parent journal recorded for the subagent: its spawn tool, the child tool events an
ACP runner tags with `data.subagentId`, and its lifecycle as the task given and how it ended.
Codex records only lifecycle for a child thread, and Antigravity versions that complete
`invoke_subagent` without its conversation id record only the spawn. A pinned worker,
including a released attempt, reads within its recorded lease. Pages are cursor-based: a row
still being written is read once complete, a replaced transcript restarts with `reset`, and
an empty page with `hasMore` on a long journal asks the reader to continue.

After runner or host failure, reads expose failure and recovery instructions.
Explicit `create` with the recorded `resumeSessionId` retains the Farmslot session
ID and command history, and starts a new generation only after confirmed cleanup
of the previous generation. It preserves the working directory and native account configuration.
It never starts a blank conversation as a recovery fallback. Unknown acceptance
remains unknown, including after resume. Stale approval IDs cannot target the new
generation. An interrupt reply acknowledges native control; the ordered terminal
turn event supplies the actual interrupted/completed outcome.

The host uses source entry points with the workspace TypeScript loader during
development, and packaged `dist/native` entry points after `yarn workspace
@farmslot/agent-runtime build`. Ship the entire native output directory. Existing
hosts retain their loaded code until stopped. Finish/close sessions before an
operator stops the supervisor for an upgrade; restarting the gateway alone keeps
those sessions on the existing host.

A partial ownership claim or a surviving process whose death cannot be verified
blocks automatic takeover. Inspect `host.log`, the private lock/worker records,
and the recorded process groups before removing a stale claim. Never remove a
lock while its supervisor or host is alive. PID reuse is treated conservatively;
the runtime does not kill an unrelated live group to force recovery. The supervisor and each runner track OS descendant identity and retain detached
children for cleanup. They stop observed owners before the final process scan and
verify process start metadata before each signal. Processes that fully daemonize
and reparent between scans cannot be attributed reliably; full OS containment and
node-loss survival remain outside this phase. Journals currently remain on disk for the
session lifetime and load into host memory; archival/compaction is not implemented.

See the staged live proof in the runner validation operations guide. Run the local
regression family from the package directory:

```sh
cd packages/agent-runtime
node ../../scripts/quality/run-tsx-tests.mjs --cwd . --tsconfig tsconfig.json --workers 2 src/native/durability*.test.ts
```

The host tests need permission to bind local Unix sockets.
