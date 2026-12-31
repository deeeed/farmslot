# ADR-039: Portable Run Bundles for Cross-Gateway Reference Seeding

**Status:** Accepted
**Date:** 2026-06-27
**Relates to:** [ADR-005](005-state-persistence.md), [ADR-024](024-run-lanes-and-run-family-model.md), [ADR-025](025-run-family-observability.md), [ADR-030](030-replay-provenance-and-reference-evals.md), [ADR-036](036-cli-gateway-profiles.md)

## Context

Farmslot operators increasingly work in **parallel git worktrees** while keeping a single **canonical operator plane** on the main clone (gateway `7777`, Companion, durable `.runs/` history).

Today that split breaks down for eval validation:

1. **Run history is gateway-local.** `.runs/{id}.json` lives under the gateway process's `farmslotRoot` ([`services/gateway/src/runs/store.ts`](../../services/gateway/src/runs/store.ts)). A worktree sandbox on `7778` starts with an empty store.
2. **`prior-run` eval references require local run records.** `eval.experiment.create` with `{ kind: 'prior-run', runId }` calls `getRun()` in the connected gateway ([`services/gateway/src/methods/eval/source-resolution.ts`](../../services/gateway/src/methods/eval/source-resolution.ts)). Main-history run IDs are invisible in sandboxes.
3. **`package` import works but is manual.** ADR-030 made `ResultPackageManifest` the portable comparison unit. The `#evals` cockpit already accepts `{ kind: 'package', packagePath }`, but operators must hand-locate `reference.result-package.json` and sibling artifacts — there is no first-class export path.
4. **`FARMSLOT_RUNS_DIR` sharing is a footgun.** Pointing a sandbox gateway at main `.runs/` makes `prior-run` resolve, but new trials also write into canonical history unless the operator is extremely disciplined.
5. **ADR-030 follow-up #8 is adjacent, not sufficient.** Portable replay delta targets cross-slot hydration of artifact-only comparison branches. Worktree seeding needs cross-**gateway** reference portability without polluting main history.

The immediate product goal: **worktree agents can seed themselves with reference runs/packages from main**, run comparison/eval candidates locally, and keep real production history on main unless explicitly merged.

This ADR is the **transport layer** for that workflow. It must not fork the eval product model in [ADR-030](030-replay-provenance-and-reference-evals.md) or replace the future **corpus / suite** surfaces described there.

## Long-Term End State

Farmslot should converge on four distinct layers. Each layer has one job; conflating them creates the history-fragmentation and ontology drift problems we are trying to avoid.

| Layer                | Job                                                           | Durable home                                             | Mutable?               |
| -------------------- | ------------------------------------------------------------- | -------------------------------------------------------- | ---------------------- |
| **Operator plane**   | Live dispatches, monitoring, decisions, Companion history     | Main gateway `.runs/` + task trees                       | Yes — operational      |
| **Eval packages**    | Comparison evidence, rubric inputs, regression identity       | `ResultPackageManifest` under `projects/.../evals/...`   | Immutable once `final` |
| **Corpus / dataset** | Curated catalog of known-good references and recurring cases  | Future gateway-owned corpus store (ADR-030 follow-up #6) | Curated append/replace |
| **Portable bundles** | Explicit import/export between gateways, machines, and agents | `*.farmrun` files (transport only)                       | N/A — snapshots        |

**Canonical operator model (steady state):**

```text
Main clone (7777)          Worktree sandboxes (7778+)
─────────────────          ─────────────────────────
canonical .runs/    ──export──►  *.farmrun bundle
canonical packages           import (seed / reference-only)
real dispatches/evals        candidate trials (throwaway or promote-back)
Companion history            optional promote-back of packages only
```

**Promotion rule:** sandboxes may import references freely, but **candidate outcomes return to main** only via explicit promote/import of packages or new comparison runs — never by shared-writes into main `.runs/`.

**Relationship to ADR-030 suite/corpus:**

- **Dataset / suite draft** (ADR-030 §13) = _planning_ over many cases. The `#evals` cockpit already fans out `eval.experiment.create` / `eval.trial.start` per case.
- **Suite execution history** (future) = gateway-owned progress over many experiments. Bundles are **not** a suite runtime; they are snapshots _of_ suite/corpus selections for transport.
- **Corpus** (future) = versioned reference packages keyed by `datasetId` / `datasetItemId`. Corpus export is a **batch bundle of packages**, not a second run database.

**Relationship to portable replay delta (ADR-030 follow-up #8):**

- Bundles move **evidence and metadata** across gateways.
- Replay delta moves **re-appliable contribution patches** across slots.
- A `full` profile bundle may eventually embed delta payloads; the concerns stay separate.

**Companion / Command Center steady state:**

- **Companion:** read-only consumer of whichever gateway profile is active. No import UX — imported sandboxes appear automatically after CLI seed.
- **Command Center:** corpus/suite surfaces own batch _selection_; export/import buttons call the same bundle library as CLI.
- **CLI + agents:** primary automation path for worktree seeding and promote-back.

## Decision

Add a **portable run bundle** format and **CLI-first export/import** commands. Bundles are the interchange layer between gateways; they do not replace `ResultPackageManifest` as the eval comparison contract.

### 1. Bundle format: `farmrun` v1

A `*.farmrun` file is a **zstd-compressed tar** with a content-addressed manifest and payload entries (hash + byte verification on import).

```
farmrun-v1/
  manifest.json          # schema version, export profile, source provenance
  runs/                  # one or more Run JSON records (gateway shape)
  tasks/                 # relative task trees keyed by manifest task keys
  packages/              # optional ResultPackageManifest + EvalExperimentManifest copies
  analytics/             # optional per-run analytics slices (omit in reference profile)
```

`manifest.json` (minimum fields):

| Field                 | Purpose                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `version`             | `1`                                                                  |
| `profile`             | `reference` \| `family` \| `full`                                    |
| `exportedAt`          | ISO timestamp                                                        |
| `source.gatewayUrl`   | e.g. `ws://localhost:7777`                                           |
| `source.farmslotRoot` | absolute path at export time (informational)                         |
| `source.runIds`       | original run IDs                                                     |
| `entries`             | map of logical keys → `{ sha256, bytes, path }` for integrity        |
| `remapPolicy`         | hints for import (`preserve-ids` \| `remap-ids` \| `reference-only`) |

**Profiles:**

- **`reference`** (default) — enough to seed eval comparisons: run metadata, task inputs + diff/evidence artifacts needed by `resolvePriorRunSource`, and any existing result packages. Omits active/monitoring fields and analytics.
- **`family`** — all runs sharing a `familyId`, plus shared task artifacts deduped by content hash.
- **`full`** — reference profile + analytics + quarantine-safe optional extras for forensic/debug export.

Bundles must be **public-safe**: no pool secrets, gateway tokens, or slot credentials. Strip or refuse export when run artifacts embed local paths that cannot be relocated; record `missingData` in manifest instead of failing the whole export when non-critical artifacts are absent.

### 2. Batch export scope

**Yes, batch export belongs in the long-term design — but not as a separate product surface.**

The `farmrun` format is intentionally **multi-entry** from v1 so batch and single export share one codec. What ships in phases:

| Phase    | Batch selector                                                         | Primary use                                                            |
| -------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **v1**   | `--family-id <id>` (implicit when exporting one run that has siblings) | Seed a comparison family into a sandbox                                |
| **v1**   | repeated `--run-id` or stdin list                                      | Agent script: export N baselines in one archive                        |
| **v1.1** | `--tag`, `--lane`, `--project`, `--since`                              | Operator collections, demo/review sets                                 |
| **v1.1** | `--eval-experiment <manifestPath>`                                     | Export one experiment's reference + candidate packages                 |
| **v2**   | `--suite-draft <manifestPath>`                                         | Snapshot a local `#evals` basket for offline replay on another gateway |
| **v3**   | `--corpus-slice datasetId/itemIds`                                     | Corpus migration once ADR-030 follow-up #6 lands                       |

**v1 does not need** a parallel `farmslot runs export-batch` command. One `farmslot runs export` with selector flags produces one `*.farmrun` containing N runs/tasks/packages. Import always accepts multi-entry bundles; default import mode applies per entry.

**Batch import semantics** (same human/protocol mapping as single import; default is `seed`):

- `seed` (default) — remap all run IDs; preserve `familyId` grouping when the bundle profile is `family`.
- `reference-only` (`--read-only`) — import all packages; create read-only stubs for runs.
- `mirror` (`--keep-ids`) — refused for multi-entry bundles unless `--force` (too risky for accidental history collision).

**What batch export is not:**

- Not a replacement for gateway-owned suite execution history.
- Not a corpus database — exporting 50 runs does not make them curated; corpus curation is a separate promote step.
- Not a live sync protocol — bundles are point-in-time snapshots, not subscriptions.

### 3. CLI commands (v1 surface)

Ship in `@farmslot/cli` first (ADR-036: profiles let any checkout target any gateway).

#### Human CLI surface (primary)

Operators should not need to learn protocol vocabulary. The CLI exposes plain flags; RPC/protocol keep the internal enum names.

**Export:**

```bash
farmslot runs export <runId> -o baseline.farmrun
farmslot runs export --family-id <familyId> -o family.farmrun
farmslot runs export --run-id <id1> --run-id <id2> -o refs.farmrun
farmslot runs export <runId> -o dump.farmrun --forensic
farmslot runs export <runId> --as-package /tmp/candidate.result-package.json
farmslot runs bundle ls baseline.farmrun
```

| Human flag    | Protocol profile | When                    |
| ------------- | ---------------- | ----------------------- |
| _(none)_      | `reference`      | Default baseline export |
| `--family-id` | `family` (auto)  | Whole comparison family |
| `--forensic`  | `full`           | Support / debug only    |

**Import:**

```bash
farmslot runs import baseline.farmrun
farmslot runs import baseline.farmrun --read-only
farmslot runs import baseline.farmrun --keep-ids --force
farmslot --url ws://localhost:7778 runs import baseline.farmrun
```

| Human flag                 | Protocol mode    | When                                             |
| -------------------------- | ---------------- | ------------------------------------------------ |
| _(none)_                   | `seed`           | **Default** — writable sandbox copy, new run IDs |
| `--read-only`              | `reference-only` | Packages + stubs; eval display only              |
| `--keep-ids` (+ `--force`) | `mirror`         | Disaster recovery; not worktrees                 |

Legacy hidden flags `--profile` and `--mode` remain for scripts and RPC callers.

#### Protocol import modes (internal)

| Mode                             | Behavior                                                                                                                                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seed` (**CLI default**)         | Imports run records + task trees with **new run IDs** and `provenance.importedFrom` pointing at source IDs. Enables `prior-run` and comparison sibling launches in the target gateway without ID collision.    |
| `reference-only` (`--read-only`) | Writes packages + minimal run stubs marked `imported: true`, `readOnly: true`. Enables `eval.experiment.create` `package` and read-only `prior-run` display; **does not** allow relaunch/monitor as if native. |
| `mirror` (`--keep-ids`)          | Preserves original run IDs. Refused when a conflicting ID already exists unless `--force`. For disaster recovery, not daily worktree use.                                                                      |

Default target roots:

- Export reads from `FARMSLOT_ROOT` or the connected gateway's reported root.
- Import writes to the **target gateway's** `.runs/` and orchestrator task roots (`projects/.../tasks/...`), remapping `taskFile` paths on import.

### 4. Gateway RPC (v1.1, optional)

CLI filesystem export/import is sufficient for worktree seeding. Defer gateway methods until Command Center needs in-browser export:

- `run.bundle.export` — returns bundle bytes or a temp path + manifest summary
- `run.bundle.import` — validates manifest, applies import mode, returns imported run IDs

CLI remains the automation/agent contract; RPC is a thin wrapper over the same library code.

### 5. Eval integration

Import/export must align with ADR-030, not fork it:

1. **Preferred eval seed path after import:** `eval.experiment.create` with `{ kind: 'package', packagePath }` when the bundle included packages; `{ kind: 'prior-run', runId }` only after `seed` mode imported a resolvable run.
2. **Export should emit packages when present.** If the run participated in an eval experiment, include `reference.result-package.json` / `candidate.result-package.json` and experiment manifest paths in the bundle.
3. **`reference-only` imports** must not register writable comparison branches that violate `start-ref-policy.ts` remote-branch guards. Packages remain the safe comparison substrate.

### 6. UI scope

| Surface                            | v1          | Rationale                                                                                                                                                                              |
| ---------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CLI**                            | Yes         | Agents and worktree scripts need deterministic, scriptable seeding.                                                                                                                    |
| **Command Center `#evals`**        | Light touch | Reuse existing manual `package` path field; add optional post-import "browse bundles" only if CLI proves insufficient.                                                                 |
| **Run detail**                     | Defer       | Optional "Export reference bundle…" button in v1.1 once CLI stabilizes.                                                                                                                |
| **Companion**                      | **No**      | Companion reads whatever the connected gateway exposes. After sandbox import, runs appear automatically — no mobile-specific import UX. Operators who need seeding use CLI or desktop. |
| **Family compare / observability** | No change   | Imported runs use normal family projections once seeded.                                                                                                                               |

### 7. Operator model (canonical workflow)

**Main** stays the production operator plane. **Worktrees** seed sandboxes:

```text
Main:     farmslot runs export <baselineRunId> -o /tmp/baseline.farmrun
Worktree: farmslot --gateway sandbox runs import /tmp/baseline.farmrun
Worktree: farmslot --gateway sandbox rpc eval.trial.start '{...}'
```

Real dispatches/evals that must appear in Companion history still target `--gateway local` (main). Sandbox seeding is for **validating gateway/eval code changes**, not for fragmenting production history.

### 8. Non-goals (v1)

- Gateway-owned corpus database or suite execution runtime (ADR-030 follow-ups #5–#6 remain separate).
- Live sync / watch / mirror of `.runs/` between gateways (bundles are explicit snapshots only).
- Replacing `ResultPackageManifest` with raw run JSON as the comparison contract.
- Implementing portable replay delta / cross-slot patch apply (ADR-030 follow-up #8).
- Companion import UI or mobile batch upload.
- npm-published standalone CLI dependency (ADR-036 deferred item).

## Alternatives Considered

### A. Extend ADR-030 in place instead of a new ADR

**Rejected.** ADR-030 defines eval experiment/package semantics. Cross-gateway operational portability is a transport concern that spans run persistence (ADR-005), CLI profiles (ADR-036), and eval seeding. A focused ADR keeps ADR-030 readable.

### B. `FARMSLOT_RUNS_DIR` symlink/share documentation only

**Rejected.** Sharing `.runs/` conflates read and write paths; sandboxes silently append to canonical history. Bundles make import explicit and auditable.

### C. Gateway-only export via live `run.get` + manual artifact zip

**Rejected.** Filesystem-aware export handles offline main clones, large artifacts, and agent automation without requiring the source gateway to stay up.

### D. Companion import UI first

**Rejected.** Mobile operators consume history; they do not manage worktree sandboxes. CLI-first matches the parallel-agent workflow and ADR-036 automation story.

## Consequences

### Positive

- Worktree agents can self-seed reference baselines without touching main `.runs/`.
- Eval validation in gateway sandboxes (`7778`) becomes practical with explicit import modes.
- Formalizes the ad-hoc `package` path workflow ADR-030 already assumes.
- Keeps Companion and main history simple — no new mobile surfaces.

### Negative

- Bundle format maintenance (schema versioning, artifact relocation edge cases).
- Risk of duplicate family IDs if operators misuse `mirror` / `--keep-ids` on main — mitigated by defaulting imports to `seed` (writable remap) and hiding `mirror` behind `--keep-ids --force`.
- Some task artifacts remain machine-local; manifest must surface `missingData` honestly.

## Implementation Plan (after acceptance)

1. **Protocol** — `RunImportProvenance`, bundle manifest types in `@farmslot/protocol`.
2. **Library** — `packages/cli/src/run-bundle/` (or `services/gateway/src/runs/bundle/`) shared pack/unpack + validation.
3. **CLI** — `farmslot runs export|import|list-bundles` with `--gateway` targeting.
4. **Tests** — round-trip fixtures: prior-run eval create after `seed` import; `reference-only` + package eval path.
5. **Docs** — `docs/operations/worktree-operator-model.md` cross-link (operator workflow).
6. **Roadmap** — slot under ROADMAP-next item 3 (replay closure) as enabling infrastructure for item 4 (eval regression program).

## Follow-Ups

1. v1.1 selectors: `--tag`, `--lane`, `--eval-experiment`, `--suite-draft`.
2. Command Center export on run detail + family compare ("Export family bundle…").
3. Gateway RPC wrapper (`run.bundle.export` / `run.bundle.import`) once UI needs it.
4. `farmslot runs import --seed-eval <bundle>` — import + auto `eval.experiment.create` per package.
5. **Promote-back flow:** sandbox candidate → `--as-package` export → main import as new comparison sibling.
6. Corpus slice export once ADR-030 follow-up #6 lands (batch of curated reference packages, not raw runs).
7. Coordinate with ADR-030 follow-up #8 so `full` profile bundles can embed replay-delta payloads.

## Amendment 1: 2026-10-15 gateway-retained run artifacts

**Status:** Accepted by the lead, 2026-10-15, at `978e2e27`. Implementation pending.
**Normative specification:** [Retained run artifacts](../reference/retained-run-artifacts.md).

### Decision

Use the existing farmrun-v1 manifest and payload layout as the gateway's retained
artifact home under `FARMSLOT_HOME`. Materialize immutable, digest-addressed bundles
when completion, output review or publication produces a report or evidence.
The owning Run store durably binds one bundle root under its data home. Gateways
sharing that Run store use the same binding, not a sandbox's private auth home.
The Run store keeps references; decisions, reviews and attestations pin their
digest. This extends the original transport-only scope without
creating another run database or changing eval-package authority.

Command Center, Companion, CLI, publication and artifact HTTP reads use these
bundles. Only explicit capture/backfill may read a slot. Slot reuse, cleanup,
node downtime and mark-reviewed cannot change a retained report. Read a verified
manifest index directly; do not unpack an archive or rescan a slot per view.

A stale review binding is a visible warning when reading an available report,
not a reason to hide it. Reading never grants proof or publication admission.
ADR-062's canonical reader, package validation, selection and judgment rules
remain authoritative.

Default limits are 2 GiB per bundle and 20 GiB per owning store, including a
protected 512 MiB report/metadata reserve. Reserve mandatory metadata before
admission and commit produced reports before media. Media quota exhaustion must
leave reports readable, with missing media explicit. Recording/transcode limits
stay unchanged.

Preserve ADR-062's separate lifetimes: history pins reports and lightweight frozen
metadata; unresolved gates and required published references pin media.
Unpinned media follows its existing 30-day Storage policy and may become pruned
without changing manifest identity or historical verdicts. GC shares the capture
commit lock and removes only eligible media, unreferenced bundles and abandoned
staging. It cannot evict pinned evidence or active reservations.

One supported backfill command captures existing done/failed runs while their
source remains available. It preserves run identity, verdicts and historical
bindings, records missing or changed bytes honestly, and never executes work.

### Public surface

- `farmslot runs bundle retain <runId>` in `@farmslot/cli` calls `run.bundle.retain`.
  Operators use this idempotent command for historical backfill.
- `@farmslot/run-bundle` owns experimental `materializeRunBundle` and
  `resolveRunBundleEntry` exports, using the existing v1 codec and integrity rules.
  Gateway capture, HTTP readers and export consume them.
- Additive protocol bundle references carry the digest to existing run, gate and
  artifact consumers. Existing SDK evidence reader/model/validator APIs remain.
  New surface is experimental and ships with normal package versioning.

### Rationale and consequences

Remote artifact discovery makes report latency depend on the node and allows a
reused slot to invalidate history. One local immutable capture removes that
read-time dependency. It costs bounded gateway disk and copy work at capture.
Incomplete historical data remains explicit; retention does not manufacture
missing proof. Export/import continue to use the same portable bundle format.

## Amendment 2: 2026-10-20 settled-run retention

**Status:** Accepted (lead, 2026-10-20).
**Related:** [ADR-056](056-runner-session-archive.md) (session archives),
[ADR-058](058-static-review-and-farm-owned-qa.md) (review workspaces),
[ADR-062](062-recorded-run-evidence.md) (evidence lifetimes),
[ADR-065](065-fail-closed-run-lifecycle.md) (settled-run guards).
**Normative specification:** [Settled-run retention](../reference/retained-run-artifacts.md#settled-run-retention).

### Context

A run kept its record, task directory with recordings, session archive, review
workspace, native worker state and bundle until an operator deleted it. Archive
kept them forever, and task pins were never removed. On the dev farm host this
filled the disk while runs worked: 21 GB free fell to 14 GB in 3.5 hours. The
owner's rule (2026-10-19) is that completely done runs are cleaned up, with no
archive.

### Decision

The gateway runs one retention pass 10 minutes after it starts and then every
hour. It deletes a run, and the storage only that run owns, when all of these
hold:

- the run is done or cancelled, or archived;
- it settled at least 48 hours ago;
- it needs none of its execution storage: no open decision, its review workspace
  is cleaned, no closeout is pending and no native worker is held;
- it holds no slot and has no pending backlog reconciliation;
- it carries no operator tags;
- it has no PR, or its PR is merged or closed.

Live, gated, blocked and unarchived failed runs are never selected. A PR the run
does not record as merged or closed is checked under every identity the run has:
the review-session identity (adopted target, PR work, PR link or `owner/repo#N`
ticket) and its number in the project's repository. It counts as settled only when
the pass read those repositories' open PRs and none is among them. An
unresolvable identity, an unreadable repository or a possibly truncated list keeps
the run.

Deleting the run releases its backlog link without requeueing the item, as
archiving a blocked run does, and releases its history pin. The bundle store's
collector then removes bundles no remaining run references. Just before deleting
each run, the pass rechecks it and, in the same synchronous step, moves aside the
directories no other run references and no run being admitted holds: its task
directory under a farm task root, and its review-workspace directory and native
worker state on the gateway's own node. Each move is recorded first. A refused
delete moves them back; an interrupted pass's directories go back if their run
still exists and are purged once it is gone. A directory on another volume, which
cannot move reversibly, keeps its run. Task pins whose task directory no longer
exists are removed 48 hours after they were written. Other nodes' storage and slot
checkouts are left to their owners.

### Rationale and consequences

Published PR evidence lives in the project's artifacts repository, so deleting a
merged or closed run's local bundle leaves its PR intact. Archive becomes a
48-hour holding state rather than permanent history. A deleted run also leaves
roadmap delivery lineage, family observability, evaluation trial results and
review-round history. Operator tags keep a run for those uses.

Shared caches (review repositories and support caches, slot scaffolding) and the
bundle store budget keep their existing owners. Storage on other nodes has no
retention pass yet. Settled runs with stale open decisions stay until those
decisions are resolved.

### Public surface

No RPC or protocol change. `@farmslot/run-bundle` exports `runBundleRefs`, the one
list of a run's bundle references that GC, readers and retention share.
`services/gateway/scripts/run-retention-plan.ts` is a read-only dry run of the pass
that lists entries and GB per store.

## Amendment 3: 2026-10-29 permanent run history and movable storage

**Status:** Accepted by Arthur, 2026-11-09 (proposed 2026-10-29), with Amendment 6. Supersedes Amendment 2's deletion policy. Amendment 13 lets an operator give archived storage an expiry.

Retention never deletes run records. Active and archived JSON records remain in
place and visible in Command Center forever. The existing settled/48-hour,
PR, tag, ownership and admission guards select storage for archival only.
Storage moves into `FARMSLOT_RUN_ARCHIVE_ROOT`, defaulting to `run-archive` under
the farm home. A run's existing links record its restore manifest. The manifest
journals original paths and archive destinations, preserving relative paths,
bytes, modes and symlinks. Repeated/interrupted moves retain every generation.
Cross-volume moves verify the copy before removing the source copy.

The root must already exist and the gateway process must successfully write and
sync a probe there before any move. Missing/unwritable roots fail the pass loudly;
there is no deletion fallback. Old retention trash is archived with its restore
metadata. Gateway startup/capture no longer invoke destructive bundle GC; budget
admission continues to refuse insufficient capacity. Inactive reservations and
abandoned capture scaffolding are archived before admission rather than charged
forever. Only selection and staging hold admission locks; bulk copying does not.
Since 2026-11-25 a capture runs that selection only at the archive threshold or
when its own declared bytes would cross the cap; the hourly pass and dispatch
admission refusals run it otherwise, because it reads every run record and capture intent
under the store lock.
Operators restore storage
using the recorded paths while its run is inactive. Automated restore is outside
this change.

A tag no longer pins a run's storage, because archival is a reversible move with a restore
manifest, not a delete. Only the explicit `keep` tag holds a run's storage in place.

### Public surface

One environment setting, `FARMSLOT_RUN_ARCHIVE_ROOT`. The hourly gateway pass and
read-only retention-plan script remain the consumers. Run records use the existing
`links` field for a local manifest reference; no public package or RPC change.
The private `@farmslot/run-bundle` housekeeping selector is consumed by gateway
admission, by capture under capacity pressure, and by hourly archival. No worker
protocol changes.

## Amendment 4: 2026-11-01 run-end episode capture

**Status:** Accepted, lead-approved amendment (2026-11-01). Implementation: [#1663](https://github.com/deeeed/farmslot/pull/1663).
**Specification:** [Run episodes](../reference/run-episodes.md).

### Decision

Every run that ends (done, failed or cancelled) records one small episode: a
`farmslot-episode-v1` JSON describing the run as input, trajectory and labels.
The ADR-053 transition router writes it through the advisory `episode-capture`
effect, which runs after `backlog-settle` and after the slot teardown, so it never
delays a slot. A failure is recorded on the transition result and never blocks or
reverts the terminal state. An operator completion (force complete, output close,
a result decision, adoption, re-review or supersede) releases its slot only after
the router returns and its locks are free, so its transition skips the effect and
the caller writes the episode once that release is done. The hourly retention
pass retries any run still missing one, first and independently of archival:
each pass
captures every ended run updated since the last pass whose episode is missing or
describes an older revision. A failure keeps that pass's watermark at the failed
run.

An episode lists references, not copies. Each file is a task-relative path plus
the sha256 that the run's output inventory or a retained bundle manifest already
recorded, with the bundle digest when a retained copy holds the bytes. Capture
reads only those small manifests and the task's binding and receipt. It never opens, re-reads or re-hashes an
artifact, and an inventory entry without a recorded digest is counted, not hashed.
Media is counted and follows the existing retention policy.

- **Input:** ticket, branch, start ref, dispatch head, PR, and the task, checklist,
  diff and action-manifest files.
- **Trajectory:** the recipe documents, every recipe-run directory the inventory
  names (failed attempts included), agent contexts with their session-archive
  digests (ADR-056), steps and recovery attempts.
- **Labels:** outcome, failed step, error, decisions, review results,
  recipe-quality outputs, and evidence and acceptance manifests.

Retained bundles are immutable and digest-addressed, so the episode lives beside
the run record rather than inside a bundle: `<runs dir>/episodes/<run-id>.json`.
Like the record, it is kept forever. Earlier attempts' bytes stay where the run
left them and are preserved by Amendment 3's task-dir archival; the episode's
digests verify them. The schema is project-neutral, and a project contributes
only its pack (action manifests and recipes).

### Rationale and consequences

A run's training value used to depend on which side store survived. Analytics
rows outlive records, bundles keep only the selected attempt, and transcripts
link to runs only through session ids. One capture point at run end makes every
future run a complete episode for one small file write, using digests that
already exist. Offline tools derive app maps and recipe scores from episodes; the
gateway computes neither.

### Public surface

- `<runs dir>/episodes/<run-id>.json` (`farmslot-episode-v1`), plus the retry
  pass's `episodes/watermark.json`. No new RPC and no protocol type.
- `farmslot runs bundle retain <runId>` also rewrites that run's episode, so a
  backfilled capture's digests reach it.
- The `episode-capture` effect outcome appears on terminal transition results.
- Each episode carries `provenance`: the recipe provider package and version and
  every library's pinned revision (or packaged fingerprint), copied from the
  task's node-verified receipt (`artifacts/harness-provenance.json`, refreshed at
  release, also after a repin) or else its binding (`inputs/recipe-binding.json`,
  ADR-069). Null for an unbound task or an unreadable binding; a re-capture after
  the task copy is archived keeps the recorded value. Offline tools use it to tell
  which recipe library a run used, never inferring it from text.
  `mirrored` is true only when the completion step captured the output and no
  agent attempt began after that capture. It is false otherwise (cancelled while
  monitoring, even after a manual mirror refresh, or during a review fix after
  completion); a repin after the receipt's `recordedAt` is then not reflected.

## Amendment 5: 2026-11-08 archive retained media on pressure

**Status:** Accepted, lead-approved amendment (2026-11-08).
**Specification:** [Retained run artifacts](../reference/retained-run-artifacts.md#limits-retention-and-gc).

At 85% of admission's charged total, archive oldest unpinned retained media
toward 70%, leaving capture headroom without repeatedly crossing one threshold.
Expiry uses the same verified copy before source removal, replacing media deletion.
Keep manifests and metadata in the store; journal media locations in availability's
`archivedPaths` before unlinking and updating recorded bytes. Readers fall back
to that location and verify size and digest. Admission retries in the same capture.
Missing archives preserve source bytes and refuse reclamation. Capacity warnings
and archive events use the existing `monitor.violation` board and health channel.

## Amendment 6: 2026-11-09 one farm root per instance, one path resolver

**Status:** Accepted by Arthur, 2026-11-09. Implementation pending.

A farm instance is one `FARMSLOT_HOME`, chosen per process by `FARMSLOT_HOME` or
`--home`; the default is `~/.farmslot`. Any number of instances may run side by
side on one machine, and nothing assumes a single instance. Every path an
instance reads or writes comes from one pure resolver, `resolveFarmPaths({ home,
role })` in `@farmslot/protocol/node`; the shell reads the same values from
`farmslot paths --json`. Callers export resolved paths to hooks and packs, which
never derive their own. `role` (gateway or node) only adds the gateway-role stores
to the output; it never changes where a shared path lives. No module-level path
constants or shell fallbacks remain.

The gateway and node roles share one layout. `config/` holds `instance.json`
(name, ports, data root) and credentials; `pool/`, `projects/` and `code/` (node,
CLI snapshots, `bin/farmslot`, support bundles) hold configuration and code;
`state/` holds runs, task pins, native sessions, review workspaces, sources, node
link, logs, tmp and cache, and gateway-role stores; `backups/` holds dated
backups. Heavy data lives under `FARMSLOT_DATA` (default `$FARMSLOT_HOME/data`;
one subdirectory per instance on a shared volume): the run-bundle store
(Amendment 1), the run archive (Amendments 3 and 5, replacing the
`FARMSLOT_RUN_ARCHIVE_ROOT` default), archived task pins, canary evidence and
datasets. The instance name is a label for services, sockets and ports, never a
path. The gateway takes each node's paths from that node's report. Slot runtime
is keyed by instance, and prepare refuses a slot another instance has claimed.

In layout 2 only `FARMSLOT_HOME` and `FARMSLOT_DATA` are overridable, and
per-store variables such as `FARMSLOT_POOL_DIR`, `FARMSLOT_RUNS_DIR` and
`FARMSLOT_RUN_ARCHIVE_ROOT` are ignored. In the legacy layout they remain the
supported overrides. The resolver never prints; `farmslot paths --json` lists
the overrides in effect as `envOverrides`. A CI test runs two instances on one
machine and proves their paths are disjoint.

The resolver first reports each machine's current layout unchanged. Migration
then runs per instance and per machine in an idle window: copy and verify,
rename the old location, restart and read back; rollback renames it back. No
symlinks. The dev instance is the farm's only instance. The unused prod
instance's files are deleted once nothing reads them; any unique run history,
evidence or datasets they hold move to `FARMSLOT_DATA` first. Settled task pins
are archived to `FARMSLOT_DATA`, never deleted. Directories with no reader are
archived there too.

## Amendment 7: 2026-11-09 recreatable run storage is deleted, not archived

**Status:** Accepted by Arthur, 2026-11-09.

Task pins and run-owned review workspaces are recreatable copies. Retention deletes them under the same eligibility, admission and ownership checks used for archival, and journals each intent before deletion in the run's storage manifest, without a destination, for recovery at the next pass. Recovery records missing sources as deleted; surviving sources go through eligibility checks again and become deleted or kept with a reason. Archival and restore skip these entries. Shared review caches remain untouched. Everything else keeps Amendments 3 and 5 archival, including agent logs and session archives, final reports and task directories, run bundles and evidence. Run records are still never deleted. Existing archived pins and workspaces remain archived.

## Amendment 8: 2026-11-13 seven-day retention for runs not on an open PR

**Status:** Accepted by Arthur, 2026-11-13.
**Specification:** [Settled-run retention](../reference/retained-run-artifacts.md#settled-run-retention).

### Decision

Every run on an open PR keeps its storage, whatever its age, as before. So does a run
whose PR state cannot be read (unreadable repository, possibly truncated open-PR list,
unresolvable identity, or a `review-pr` run with no PR identity). A live open PR counts
as open even if a run recorded it closed, since a PR can be reopened; a recorded close
settles a run only when its open-PR lists were read completely, and a recorded merge
always does. A run family shares the open or unknown state of any member, so a root
that never recorded the PR stays with it. Other settled runs keep their storage
for 7 days instead of 48 hours. One setting, `runBundleRetention.runRetentionDays` in
the gateway's `run-bundle-retention.json`, changes that age; task pins use the same
age.

Whatever the PR state, an unsettled run holds what it still reads: a follow-up
(`review-pr`, `pr-complete` or `update-branch` with a parent) holds its run family,
and an in-flight review holds the prior run its repeat-review context recorded. The
pass checks these again from the current runs just before it moves each run. The
other holds stay as they were.

### Rationale and consequences

Holding every run on an open PR keeps every warm review chain, owner and inherited
run family a PR still needs, without modelling each reader's selection. A narrower
hold (only the latest review per PR) was tried and dropped: warm-review readers filter
by owner, lineage, intake and session in ways a single rule kept missing. For runs
whose PR closed or that never had one, 48 hours released history and evidence before
follow-ups and re-reviews of slow PRs could use it; seven days keeps a week on local
disk. When the disk gets tight the operator lowers the setting (for example to 3)
without a code change. Storage still moves to the run archive under Amendments 3
and 7, so a released run stays restorable.

A follow-up dispatched after the storage of a live member of its run family was
archived fails to write its task: inheritance reads the bundles of the root, the parent
and every other member with a live run record (members whose record was archived are
skipped), so dispatch is refused until the operator restores the storage of each such
member from its archive manifest.

## Amendment 9: 2026-11-24 retention for stores no run owns

**Status:** Proposed.
**Specification:** [Stores no run owns](../reference/retained-run-artifacts.md#stores-no-run-owns).

### Decision

Amendment 2 left shared review caches and slot scaffolding to their owners, and
Amendment 7 kept shared review caches out of the run pass. Neither owner ever
pruned them: on 2026-11-24 the macwork gateway held 4.5 GB of review support caches
going back to September and 4.2 GB of slot scaffolding, most of it older than the
retention age, with 22 GB left on its system disk. The review cache cleanup existed
only behind the manual `run.cleanup` RPC, and scaffolding collected by a release
with no owning run was never read or moved.

The hourly retention turn now handles both after the run pass, each step
independent of the other and of the run pass's result:

- it runs the review execution cache cleanup that `run.cleanup` runs, with the same
  protections (no cache a run still needs, none a run record references); and
- it moves orphan slot scaffolding collections older than `runRetentionDays` to the
  run archive with a restore manifest per slot, under Amendment 3's verified move.

An unavailable archive root skips the scaffolding move with a gateway warning; it
never fails the pass and never falls back to deleting.

### Rationale and consequences

The caches are recreatable and the cleanup's protections already gate `run.cleanup`,
so deleting them follows Amendment 7. Scaffolding holds released task directories
and runner observability with no run record to restore from, so it keeps Amendment
3's archival. Scaffolding collected for a run already lives in that run's session
archive and is unchanged. Session archives stay with their runs under the existing
eligibility; they move to the run archive like other run storage when the run is
eligible.

## Amendment 10: 2026-11-24 run traces as private training data

**Status:** Accepted by Arthur, 2026-11-24.
**Builds on:** Amendment 4 (episodes), Amendments 3, 5 and 8 (archival and holds), [ADR-056](056-runner-session-archive.md) (session archives).
**Amends:** Amendment 4's "No new RPC and no protocol type": this amendment adds three RPCs and additive types.
**Specification:** [Run traces](../reference/run-traces.md).
**External format:** [Hugging Face agent traces](https://huggingface.co/docs/hub/en/agent-traces) and its [Session Trace Simple Format](https://huggingface.co/docs/hub/en/session-traces-format).

### Context

Amendment 4 made every ended run an episode: input, trajectory and labels, by
reference. The goal now is a dataset that can fine-tune and compare a small
validation model (task and evidence in, verdict out). The episode is the right
anchor, but the corpus behind it has three gaps.

1. **Transcripts are missing for many agents.** ADR-056 copies a transcript once,
   at slot release, one copy per agent context. By then a reviewer's session may be
   gone with its review workspace, or a slot reset removed it, and a context reused
   across rounds keeps only its last session. On the dev gateway, 605 of 1083
   episodes (56%) hold any transcript. Claude reviewers are archived 12% of the
   time, Pi reviewers 33% and Codex reviewers 72%; workers 57% to 97%. A prototype
   export of 22 graded runs found 5 worker and 18 reviewer sessions only on the
   node that ran them.
2. **Labels are references, not values.** An episode points at review results and
   acceptance manifests by digest. A training row needs the values: per-role model
   and effort, cost and tokens per role, criterion verdicts, review verdicts per
   round and the fix that answered it, the gate outcome, head SHAs, which diff was
   graded and where it lived, whether acceptance criteria were registered or
   derived, the task note text, attempt history, and external grades with their
   grader and rubric. The run record holds most of these; the graded output, the
   final and PR head SHAs, a completion acceptance snapshot, an attempt log and
   external grades have no field yet.
3. **There is no export.** Nothing builds a redacted, indexed dataset from a run
   filter, so every analysis reads live stores by hand.

### Decision

**Capture.** A runner transcript is archived when its agent session ends, not only
at slot release: worker completion, each review round, each review fix, and before a
replay or an operator completion replaces a session. Slot release stays the backstop
and retries any session still recorded `missing`. Each archive is keyed by context
and runner session, so a later round or replay never overwrites an earlier one.
Contexts and run metrics gain a list of per-session refs; the existing single ref
stays and points at the latest session, and the archive read helpers resolve its
path from the ref's session key, so History and usage follow the new layout.
Archives written before this change read as a one-session list and are never moved.
A copy writes to a temporary file and renames it; a failed copy never removes an
earlier good one. One capture runs per run at a time, and slot release joins a
pending one rather than racing it. The archive ref is patched on its own, never by
rewriting the whole metrics object. Before a replay relaunches a step, the old
session is captured synchronously from the path saved when it ended, within a time
limit; a timeout records `missing` and the replay proceeds. Other captures run after
the transition commits and never block it. Bytes stay runner-native.

**Labels.** The episode carries label values inline, as additive
`farmslot-episode-v1` fields beside the existing references: `labels.task`,
`labels.roles`, `labels.cost`, `labels.acceptance`, `labels.reviewRounds`,
`labels.gate`, `labels.attempts`, `labels.infraOnly`, `labels.output` and
`labels.git`. Every value comes from a run-record field (agent contexts, run
metrics, review attempts, the gate's acceptance ledger snapshot, decisions), so
capture still opens no task artifact. The graded output (diff sha256, whether it was
committed or left in the working tree, and the ref release parked it under), the
final head, PR head and merge SHA, a completion acceptance snapshot and an attempt
log become new run fields, written when the run records them; writing them updates
the run, and the existing retention pass then recaptures its episode. When the
graded output is recorded, the diff bytes it names are written beside the episode in
the episode store (retained bundles are content-addressed and immutable), so the
graded diff survives slot reset. Episodes that ended before this change gain label
values through a gateway bulk-recapture method using the same writer. External
grades are appended to a per-run sidecar in the episode store, through one RPC. A
grade names its source, grader, scale, rubric points and reason, several graders may
grade one run, and the schema stays project-neutral. Optional post-run interviews,
such as an ask-why `why.md`, are attached through a second RPC. An absent label
field means the episode was captured before it existed; `null` means its value is
not known.

**Storage, retention and opt-out.** Transcripts stay in `session-archives`, and
episodes and grade files in the episode store. Retention is unchanged: episodes and
grades are kept forever with the run record, and transcripts follow archival under
Amendments 3 and 5 with Amendment 8's holds, staying readable through each run's
archive manifest. A project opts out of training traces with `traces.enabled: false`
in `project.json`. Capture then keeps ADR-056's slot-release snapshot for History
only, and export skips the project's runs; export reads the flag when it runs. Run
retention itself is not changed by the opt-out.

**Export.** `farmslot runs traces export` runs in the CLI process, offline from the
gateway, on the gateway's host, with the stores resolved through `farmslot paths
--json` (Amendment 6). It reads the stores read-only (run records, episodes, grade
sidecars, session archives, and archived copies through their manifests) and builds
a dataset directory from a run filter: project, flow, date range, run family,
has-grade. Each run gets a folder with its transcripts, `labels.json`, the task and
graded diff when their bytes are retained, and its interviews; an `index.jsonl`
lists one row per run. Files are verified against their recorded sha256. A
transcript that is missing (node offline, slot reset) is reported, never a failure,
and `--update` fills it in once a later capture has it. Tokens are always exported;
a missing price is computed at export from a shipped price table and marked as such.
Claude Code, Codex and Pi stay native JSONL, which the Hub viewer reads; Grok is
converted to the Session Trace Simple Format; other runners record that no
transcript exists.

**Privacy and redaction.** Traces contain private code, testnet account data and
anything sent through the LiteLLM gateway, which is employer-owned. They are private
and local. Export redacts every file it writes, transcripts and labels alike, never
an archive in place. Export gets a basic replacing scrubber of its own, applied
line by line to file contents and file names in time linear in the input: the
exact values of the farm's configured secrets, obvious token shapes, PEM private
keys and hex keys labelled as keys (bare digests are kept), e-mail addresses and
DSNs, secret variable names matched case-sensitively (so code identifiers survive),
usernames, home paths and machine names. It reads text only; image payloads are
kept. Farmslot does not own a full secret scan: an operator who wants one sets a
scan hook, a command run on the written export that can redact or refuse it.
Redaction is a best-effort backstop, not a guarantee: an export is for the local
machine only, and sharing it, even internally, needs a human review. Farmslot has
no upload path.

**Cost.** Today's dev gateway holds a median of 7.7 MB of transcripts per run (p90
42 MB, max 154 MB). Earlier capture adds the missing reviewer and earlier-round
transcripts, at about the same size per session. Each capture costs three node calls
(exists, stat, copy) plus a local read and hash. Slot release adds one stat per
already-captured session to detect a changed source. Writing the graded diff adds
one batched Git command (one node call for a remote slot) per finalize and per
release that records the output. Transcripts stay raw JSONL because the Hub viewer
and the History readers read it directly. Label values add a few kilobytes per
episode (median 2.7 KB today). Export runs outside the gateway.

### Rationale and consequences

This extends the capture point, store and retention that Amendment 4 already
settled, rather than adding a parallel trace store or a second schema. Episodes
stay the index; transcripts stay opaque runner bytes; labels become values; export
is a read-only, offline projection. Each part adds value on its own: earlier
capture raises coverage for every later run, inline labels make episodes
self-contained, and export makes the corpus usable without touching live stores.

Runs that ended before this change keep the coverage they have; a bulk episode
recapture adds their label values. Export reports a missing transcript or label
honestly and never invents one; the only derived values are prices computed at
export, marked `export-table`.

### Public surface

- Additive episode fields under `labels` (the schema id stays `farmslot-episode-v1`)
  and additive run fields: graded output, final head, PR head, merge SHA,
  completion acceptance snapshot and attempt log; the graded diff beside the
  episode.
- Per-session archive ref lists on agent contexts and run metrics (the single refs
  stay, pointing at the latest session), listed per session in `trajectory.agents`.
- The grade and interview sidecars in the episode store, and the RPCs
  `run.grade.external.record`, `run.interview.record` and `run.episode.recapture`.
- `farmslot runs traces export [--project] [--flow] [--since] [--until] [--family] [--has-grade] [--update] --out <dir>`, offline.
- `farmslot runs episodes recapture --since <date> [--until <date>]`, a bulk episode
  rewrite (through `run.episode.recapture`) for runs that ended before this change;
  `farmslot runs bundle retain <runId>` also retries sessions still recorded
  `missing`.
- `traces.enabled` in `project.json` (default `true`).

## Amendment 11: 2026-11-26 node-hosted native journals follow their runs

**Status:** Accepted, 2026-11-26.

### Decision

A native session's journal on an execution node now follows its run. Before this, the run
pass only took native state under the gateway's own root (`executionNodeId: 'local'`), so
node hosts kept every journal forever and replayed all of them on every host start: on
2026-11-26 macpro held 477 journals (1.5 GB, back to 2026-09-24) and its host took 16 s to
become ready, past the node's start wait.

Each hourly pass, after the run pass:

- the sessions to archive are those bound by the agent contexts (`nativeSession` and
  `nativeSessionHistory`, node-hosted only) of every settled run that `runRetentionHold()`
  releases, whether or not its storage is already archived, less every session a held run
  names anywhere in its record. Open-PR runs are held by Amendment 8, so the latest review
  of an open PR keeps its sessions. A session no run references is never touched;
- at most 50 per node go to the node in one `native.session.archive` request, inside the
  gateway's `native.session` envelope, only to a connected node that declares
  `supportsSessionArchive`. It is not a public gateway method;
- the node hands them to its running host, which moves each journal to `archive/` beside
  its `sessions/` directory, out of startup replay. It archives only a closed or failed
  session whose process is confirmed stopped, with no pending request, open input or
  conversation listener; any other is kept with its reason. The request never starts or
  refreshes a host, and a host without the capability is reported unavailable; and
- the gateway records what nodes confirmed (archived, already archived, missing) in
  `native-journals.json` under the run archive root and never resends those, even after
  their run is held for a while (an archived id is never reused, so a confirmation cannot go
  stale). `missing` is final: the node's one host root has neither the journal
  nor its archive. A session a node kept is asked about again after a day; sessions an
  offline, older or other-owner node cannot take are not counted toward its 50 and are
  asked about next pass. The runs are read again just before the requests, so a run held
  since the pass began keeps its sessions.

An archived journal is never overwritten, and its session id is never reused for a new
session.

A host also stops replaying settled sessions it does not need: after a start replays a
closed or failed session whose process is confirmed stopped and nothing is pending, it
records that session's identity in `sessions/summaries/`. Later starts load the summary
instead of the journal while the journal is unchanged, and replay the journal the first
time something reads that session.

### Rationale and consequences

Archiving rather than deleting keeps a released run's conversation on disk, since run
bundles do not capture native journals. Nothing restores it automatically: an operator
moves `archive/<id>.journal` back into `sessions/` and restarts the host. Until then the
host no longer knows the session, so reading, resuming or listing it answers not found,
including a native transcript view of an old released run in the Command Center; showing
such a session as archived rather than missing is a follow-up. The archive is not pruned
yet; at about 3 MB a journal it grows with each released run, and its own retention is a
later decision. Standalone native sessions, which no run references, are out of scope.

At 50 per node an hour, macpro's backlog of about 250 released journals drains in about
5 hours after deploy, and the rest wait for their runs to settle. Pruning alone would
leave about 230 journals (0.7 GB) and a 6 s start on macpro, so the summaries are what
bring host start under 5 s.

## Amendment 12: 2026-11-26 task pins follow their runs

**Status:** Accepted by the farm lead, 2026-11-26. Arthur's confirmation of the shared content
store, a new on-disk format under the pin root, is requested with this PR.

### Decision

A task pin now follows its run's retention, under the same rule as Amendment 11's journals.
Before this, a pin went only once its task directory was gone and, on an execution node, only
once its run was archived (Amendment 7). Retention never archives a terminal run, and slot
checkouts keep task directories, so pins of settled runs stayed forever: on 2026-11-26 mini held
79 pins (29 GB, about 0.4 GB each, 17 written that day) and macwork 15 (4.6 GB).

Each hourly pass, after the run pass:

- the runs are split by `runRetentionHold()` exactly as for journals: one helper reads them
  again and applies the live follow-up reads and slot holds, inside the pin pass's admission
  fence. One rule (`taskPinRelease`) then decides pins on the gateway's own pin root (plan and
  apply) and on each node's: a held run keeps the pins of every task directory it reads (its
  task files, its review workspace's task and a park recovery's), so live runs and the latest
  review of an open PR (held by Amendment 8) can always run again. A parked run keeps its pins
  whatever its hold;
- a released run's task directories, less every directory a kept run reads, are released: their
  pins go even while the directory still exists. Both kept and released directories are compared
  by their real paths too, since a pin records its task directory's real path and a run the path
  it was given;
- just before staging, the gateway re-reads the holds of runs whose recorded or real paths
  match each pin's task directory. It indexes recorded paths once outside the staging fence
  and shares the hold check across pins for the same directory. At staging it refreshes paths
  added by live admission and paths that were missed during indexing for owners that now hold
  their storage, including archived runs read by an in-flight review or follow-up. A target that
  cannot be checked retains its pin. Unresolved held ownership also
  retains gateway pins. The gateway records a pin veto as kept and stages independently eligible
  paths in the same batch, while node retention proceeds;
- a pin no run references keeps the earlier rule and goes only once its task directory is gone,
  so manual tasks keep their pins; and
- each node pass inspects at most 32 pins (read only) and removes at most 8, and decides only
  the pins it reported. The release list, which grows with run history, travels only for
  directories whose last two path segments match one of those pins; dropping a released
  directory only keeps its pin longer. The protection list is bounded by held runs and travels
  whole, so no symlinked form of a held directory is lost. The gateway plan resolves every
  kept directory and only released directories that could name a pin. Apply indexes all
  recorded paths when there are gateway pins to check. The gateway ships the node program
  with every command, so no protocol method or capability changes.

A task whose pin was released never runs on other tooling. Verifying its execution receipt first
checks that the pin lies in the store, then refuses a missing pin with `TASK_PIN_RELEASED` (exit
5), naming the run when known and the pin path ("missing: run retention released it after its
run settled, or it was removed"). Task init names its attempt. The worker launch preflight
refuses the same way without retry: a node runtime that knows the case decides it (containment
and legacy receipts first), and for an older runtime the probe names a missing pin itself
instead of a bare ENOENT. Re-pinning from the receipt is not attempted: it would need every
recorded source to still hash to its receipt value, and installs and library checkouts move
between versions, so a fresh task pins the current tooling instead.

Pins also share their bytes. Each task pin is a full private copy of the CLI and task inputs,
about 0.4 GB, and successive CLI builds differ in a few MB, yet nothing was shared on disk. Each
node pass now links at most 8 not-yet-shared pins into a content store at `<pin
root>/.content/sha256/<aa>/<sha256>-<mode>`, on the pins' own volume:

- every regular file under a pin except its `provenance.json` becomes a hard link to the one
  entry for its content and read and exec bits, and every linked file loses its write bits (its
  read and exec bits stay, so a 0600 input stays owner-only). Pin digests hash content and exec
  bits only, so no receipt changes;
- nothing replaces a file on a hash taken elsewhere: a new entry is linked from the pin's file
  and hashed on that linked inode before it is named, and an existing entry is linked to a
  temporary name under `.content/tmp` and hashed there before it is renamed over the pin's file.
  A file that changed since the pin was fingerprinted stays private; a damaged entry is moved to
  `.content/quarantine` and the file keeps a private copy; a refused hard link (EXDEV, EPERM)
  keeps a private copy. All stay read-only, and the gateway logs each;
- the pin's whole tree (paths, kinds, exec bits, sizes and bytes) is fingerprinted before and
  compared after, using the hash taken on each linked inode (files kept private are hashed
  again). A pin whose fingerprint changed is logged and not recorded as shared. A write between
  that hash and the rename is not caught here but by the launch re-verify. A pin whose sharing
  fails is logged with its error and retried; a rotating cursor picks each pass's pins, so
  failing pins never hold back the rest. `.content/migrated` lists the pins already shared, and
  each pass logs the bytes it hashed and its seconds;
- the filesystem link count is the reference count. Inside the fence, before staging, each pass
  sweeps the next 16 of the 256 shards: an entry with one link (only the store's) whose last
  link change is over an hour old is removed, as are quarantined entries (64 a pass, on their
  own cursor) and temporary links past the same grace by their ctime. link and unlink keep the
  count exact through any crash, the sweep re-checks the count before it unlinks, and a creator
  that loses an entry to the sweep inserts its own copy instead, so a removal never takes bytes
  a pin still links; and
- the pin scan skips every dot-name, so `.content` never counts toward the 32 pins inspected.

New pins are written private as before and shared by the next pass, within about an hour; the
task producer does not link at creation, so the pass is the one store writer per node. Deleting
a pin removes only its own links: every other pin and the store keep the inode.

A write into a shared file fails with EACCES. The owning user can still chmod and write, which
would change the one shared inode; every pin sharing it then fails its launch re-verify
(`TASK_INPUT_CHANGED` or `TASK_EXECUTABLE_CHANGED`) instead of running changed bytes. Workers
run as that user, so this is detection, not prevention.

A paths migration that copies the pin root to another volume copies each link separately: the
target then needs the pins' unshared size, the copied entries are swept, and the next passes
share the pins again there. A migration inventory taken before a share pass and applied after it
refuses with "Migration bytes changed", since sharing drops write bits; take the inventory
again.

### Rationale and consequences

Pins are recreatable copies (Amendment 7), so a released run losing its pin only costs a fresh
task if that run is ever replayed after the retention window. At 8 removals per node an hour,
mini's 11 pins older than 7 days (about 4 GB) go within 2 hours of deploy. Afterwards each pin
lasts about the retention window after its run settles, so a node holds about a week of pins.
Measured 2026-11-26, sharing per file cuts what those pins hold by about five times: six pins
with six different CLI builds held 1.20 GB of CLI files and need 0.21 GB shared, and their
inputs 0.45 GB and 0.09 GB. The existing backlog shares at 8 pins per node an hour: mini's 79
pins in about 10 hours, macpro's 305 (118 GB) in about 38.

## Amendment 13: 2027-01-01 opt-in run archive expiry

**Status:** Accepted by Arthur, 2027-01-01.
**Amends:** Amendments 3 and 8.
**Specification:** [Archive expiry](../reference/retained-run-artifacts.md#archive-expiry).

### Decision

Amendment 3 moves settled run storage to the run archive, and nothing removes it from there. An
operator can now give it an age limit:

- `runBundleRetention.archiveRetentionDays` defaults to `0`: archives are kept forever and
  nothing changes on upgrade. The recommended opt-in value is `30`;
- when set, the hourly retention turn and `run.cleanup` permanently delete run storage archived
  longer ago than that; and
- a `run.cleanup` dry run lists what would go, with sizes, and why the rest stays. It accepts an
  age, so an operator can preview 30 days before turning expiry on.

An expired archive stays while Amendment 8's rules hold its run, or another run that references
the same storage: unsettled, tagged `keep`, on an open or unreadable PR, or read by an unsettled
follow-up. It also stays while any slot names the run as owner, reserved successor or unfinished
teardown. All slot rows are checked, because a claim commits its slot before the run records it;
Amendment 8's own move now asks the same way. An archive whose run has no record stays unless
`run.delete` marked it, since a missing record can also mean the wrong run store.

The purge takes the storage out of the archive in the same step as the decision, under the
admission locks, then reads the slots again. A run that took a slot in between, or a failed
second read, puts the storage back.

Run records and archive manifests are still never deleted by retention. The manifest marks each
purged entry.

### Rationale and consequences

On 2027-01-01 macpro held 136 GB across 2,417 archived runs. The deletion cannot be undone, and
the archive holds the transcripts Amendment 10 exports as training data, so expiry is a choice
each operator makes. A farm that opts in exports its traces before they reach the age limit, or
sets a longer one.

A run whose archive was purged keeps its record, links and episode. It cannot be restored or
continued from its old task directory. Bundle media, housekeeping and record archives are read
through retained bundles and are not purged.
