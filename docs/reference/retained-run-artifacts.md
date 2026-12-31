# Retained run artifacts

Status: Accepted by the lead, 2026-10-15, [ADR-039 Amendment 1](../adr/039-run-portable-bundles.md#amendment-1-2026-10-15-gateway-retained-run-artifacts).
This is the canonical retention/read contract, not a second evidence format.
It extends [ADR-062](../adr/062-recorded-run-evidence.md)'s existing reader and review authority.

## Capture and storage

The gateway MUST retain produced reports and artifacts at completion, output
review and publication-package preparation. Acquisition reuses the existing
artifact inventory/transfer producer and its run, task, execution and generation
checks. Explicit refresh operations invoke this same producer. A viewer MUST NOT
initiate remote collection or silently refresh history.

Capture the report, output inventory, selected recipe closures, selected QA
registrations, baseline comparison dependencies and their referenced screenshots,
video, timelines, ledgers and manifests. Preserve their bytes and logical paths.
Do not scan or copy an entire repository, credentials store or unrelated attempt.
The existing canonical reader and validator still determine package completeness
and proof; retention itself grants neither.

Use the existing `RunBundleManifest` v1 and logical layout:

```text
<bundle store root>/sha256/<bundle-digest>/       # store root: see below
  manifest.json
  runs/<run-id>.json
  tasks/<task-key>/...                 # captured task-relative files
  packages/...                        # when already present
  analytics/...                       # existing full-profile export only
```

The owning Run store binds its bundle root once, in durable Run-store metadata. Unless
`runBundleRetention.storeRoot` names another root, it is the owner's `run-bundles`
data directory: `FARMSLOT_DATA/run-bundles` on layout 2 (the instance's `dataRoot`,
else `FARMSLOT_DATA`, else `<owner FARMSLOT_HOME>/data`), and
`<owner FARMSLOT_HOME>/run-bundles` on the legacy layout. On the legacy layout with
`FARMSLOT_RUNS_DIR` set and no `FARMSLOT_HOME`, it is `<runs dir>/bundle-home/run-bundles`.
All readers, capture writers and GC resolve that same binding, keyed by the
canonical Run store, including when `FARMSLOT_RUNS_DIR` is shared. A sandbox's
isolated authentication home MUST NOT establish or replace that binding. A
missing or mismatched store pairing refuses capture, reference writes and GC,
leaving the owner's history untouched. Read-only sharing uses the owner's bound
store; private validation uses an isolated Run store and imported references.

The digest is SHA-256 of the exact stored `manifest.json` bytes. Existing manifest
entries bind each relative payload path, SHA-256 and byte size. The digest names
the original capture; later pruning changes availability, never its manifest or
retained bytes. A manifest entry does not assert that pruned media still exists.
`runs/` contains a
sanitized capture-time record; the existing Run store remains lifecycle authority.
For retained captures, `profile` is `reference`, `remapPolicy` is `preserve-ids`,
and `source.farmslotRoot` identifies the owning gateway root for provenance only.
No reader resolves artifact files through that informational source path.
No object database, alternate manifest or per-client package parser is introduced.

Stage under the same gateway home, enforce path containment and byte budgets,
stream-copy/hash files, then publish by atomic rename. Fence the Run reference
update against the captured run/task/generation. A concurrent successor or failed
copy MUST NOT replace a committed reference. A retry finds the committed capture through its persisted Run-store capture intent
and reference, reusing its original manifest bytes, `bundleId` and `exportedAt`.
It MUST NOT generate a new timestamp/UUID for the same intent. One store-scoped
lock serializes capacity reservation, publish/reference commit and GC; the new
bundle remains capture-pinned through the rename/reference-update window.
Staging and retained entries MUST NOT be writable through artifact readers.

The existing mutable artifact mirror is acquisition staging, not a retained read
source. Materialize from its captured inventory and selected closures. Charge
staging/mirror bytes to the same storage budget; after commit, release redundant
gateway media copies. Keep operational task inputs and source-slot files intact.
Footprint ownership counts physical copies once, as ADR-062 requires.

Missing files or differences from a historical inventory are recorded through
existing manifest `missingData` and the capture result. A partial capture is never
presented as a complete evidence closure. An available retained report remains
readable with that limitation; package integrity failures remain non-waivable.

## Run-end episodes

Every ended run also records a reference-only episode beside its record, built from the digests in its output inventory and the manifests of the bundles above. See [Run episodes](run-episodes.md) (ADR-039 Amendment 4).

## References and readers

Protocol owns `RunArtifactBundleRef`, containing the owning store identity,
bundle digest, task key and source output-inventory `manifestDigest`. That source
identity matches historical output reviews without rewriting their receipts;
changed source bytes retain a mismatch warning rather than a fabricated match.
Run output and prepared publication packages carry their capture's reference;
output decisions, review receipts and attestations bind that digest through their
existing snapshot identity. An optional current reference may advance only after
explicit new capture. Previously reviewed references MUST remain unchanged.
Mark-reviewed, archival and other metadata-only transitions MUST NOT recapture,
repoint, or rewrite report/evidence bytes.

Every artifact consumer MUST resolve from the referenced gateway bundle:

- `run.recipeRunsForRun`, report loading, artifact listing and HTTP file/range reads;
- Command Center, Companion and CLI inspection;
- `verifyRunOutputReview`, prerequisite/publication selection, descriptions and export;
- recorded-evidence acquisition feeding the existing SDK reader/model/validator.

A request carrying a gate/review identity MUST use that identity's pinned bundle,
not the Run's latest reference. Historical links retain their digest. Cross-run
or unknown references MUST be refused using the existing authorization boundary.
A run without retained bytes reports retention missing and the supported recovery
action. It MUST NOT fall back to a live slot, including when the node is online.
Before a capture exists, an in-flight run may keep its existing live operational
monitoring/progress transport. This does not make a report or artifact viewer a
slot reader: retained reads show pending capture until bytes are retained.

Use the verified local manifest as the listing/index. Immutable metadata may be
cached by bundle digest, with concurrent identical reads coalesced. Ordinary
reads MUST NOT walk a task tree, transfer node files, unpack `.farmrun`, or hash
all video to open a report. Media range serving and current transcode policy stay.
Report open must render the retained report in under two seconds on the target
operator setup, including the first read after gateway restart.

## Report availability and review validity

Read report MUST open an available bundled report read-only even if its prior
review binding is stale, incomplete or missing. Show the retained digest and a
clear warning that the bytes are not the reviewed snapshot. Preserve the prior
expected digest when known. Do not silently substitute another report or mark
it reviewed. Missing report bytes still produce an honest unavailable result.

This display allowance MUST NOT waive package integrity, claim/execution/QA
binding, visual judgment, attestation or publication policy. Report access cannot
resolve a decision or become a verdict. The shared SDK model/source adapter owns
this distinction for both clients; there is no client-specific exception mapping.

## Limits, retention and GC

Gateway-owned `runBundleRetention.maxBundleBytes` defaults to 2 GiB and
`maxStoreBytes` to 20 GiB, measured on materialized payload plus manifest bytes.
A protected `metadataReserveBytes` defaults to 512 MiB within that total. Reserve
mandatory report/lightweight-metadata capacity before admitting work/capture;
media MUST NOT consume that reservation. Count in-progress copy reservations and
mirror staging in the same budget. Recorder/transcode limits stay unchanged.

The owning gateway reads overrides from `run-bundle-retention.json` in the farm's
config directory: `${FARMSLOT_HOME}/config/` on layout 2, `${FARMSLOT_HOME}/` on the
legacy layout. A bundle-store migration rewrites the same file.

```json
{
  "runBundleRetention": {
    "maxBundleBytes": 2147483648,
    "maxStoreBytes": 25769803776,
    "metadataReserveBytes": 536870912,
    "mediaRetentionDays": 30,
    "runRetentionDays": 7,
    "archiveRetentionDays": 0
  }
}
```

This example explicitly sets a 24 GiB store budget; the default remains 20 GiB.
`runRetentionDays` sets the settled-run retention age and `archiveRetentionDays`
how long archived storage is kept (see below).
Inventory existing gateway acquisition trees before rollout and set the deployment
budget against their full physical size and available disk headroom. Historical
copies remain charged, including preserved unique media of deleted runs. Do not
exclude legacy bytes to create apparent capacity. Admission reserves all selected
media for a capture together; it does not rescan those trees for each media file.

Optional `runBundleRetention.storeRoot` selects an absolute store path, expanding
`~`. Unset, it keeps `<FARMSLOT_HOME>/run-bundles` and existing pairings. The Run
store binding compares configured roots by realpath and refuses a different store.
Missing volumes pause capture with a board capacity warning while runs continue;
heavy writes must leave the existing free-space floor.

Use the local operator CLI to move an existing store, with explicit owning roots:

```sh
TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx services/gateway/scripts/run-bundle-migrate.ts --home <home> --runs-dir <runs-dir> --target <absolute-root>
```

Under the store lock it copies the whole tree, verifies manifest entries and
recorded bytes, then switches configuration and binding through a durable journal.
Openers finish an interrupted verified switch before using either setting. Repeat
the same command to resume a partial copy or report the completed migration.
Active media transfers or staged archives, missing target volumes, unrelated target data and copies
that would cross the free-space floor are refused. The old tree is never deleted;
the command prints its retained backup path.

At 85% of charged admission bytes, archive oldest unpinned media toward 70%.
Age retention also archives media. Keep metadata and manifests in place; record
verified archive locations in availability's `archivedPaths` before removing source
media and updating recorded bytes. Readers and exports fall back to these locations
and check size and digest. Missing archives preserve source bytes. Capacity and
archival events reach the existing `monitor.violation` board and health stream.

Capture and commit the report, manifests, ledger, trace/timeline and review
metadata before media admission. Review metadata includes the result artifact
of every publish-gate review, whether the pipeline, a dispatch or a human gate
started it: prerequisite selection reads those results only from the bundle.
Media quota exhaustion MUST NOT discard or hide
a produced report: commit the available report/metadata with explicit missing
media, then retry media capture after capacity recovery. A protected-metadata
reservation failure refuses admission before new work can rely on that capacity;
it never evicts an existing report. Historical backfill also retains its report
before attempting bulk media. Missing media grants no proof or publication waiver.

The gateway follows ADR-039 Amendment 3: history stays permanently and storage
moves to the configured archive, never to a deletion sweep. It does not invoke
destructive bundle/media GC at startup, admission or capture. Older
`mediaRetentionDays` configuration does not authorize gateway payload deletion.
An artifact already unavailable before this policy remains explicit missing data;
archival does not fabricate it or waive publication/proof requirements.

The package owner selects inactive metadata reservations and abandoned intents or
staging older than 24 hours. The gateway archives these paths during the hourly
pass, before an admission that capacity refuses, and before a capture that is at
the archive threshold or would cross the cap, so abandoned reservations do not
exhaust capacity. Admission reads the store's charge from a per-process cache
that is reused only while the store root, `sha256/`, `usage/` and
`availability/` keep their stamps; `reservations/` and `staging/` are walked on
every read. Active captures remain protected. Selection and synchronous staging use
the bundle lock; cross-volume copying, verification and source cleanup happen
after admission locks are released. A missing/unwritable archive refuses the
operation without deletion. Budget admission continues to enforce capacity and
report explicit missing-media status; it never evicts history to make room.

A bundle's `usage/<digest>.json` and `availability/<digest>.json` records move
to the archive with its `sha256/<digest>` directory, right after it, in both the
settled-run pass and housekeeping. Records whose bundle already left `sha256/`
and that no run references or capture pins are archived by housekeeping, at
most 200 per pass, under the archive key `bundle-records-<UTC hour>`. They are
never deleted: availability may journal the archive locations of its media.
Explicit garbage collection removes both records with each bundle it deletes.

### Settled-run retention

ADR-039 Amendment 3 supersedes Amendment 2's deletion policy. The gateway MUST
run the pass 10 minutes after startup and hourly. It MUST keep `.runs/<id>.json`
and `.runs/archive/<id>.json` in place permanently. It MUST NOT emit `RUN_DELETED`
or release backlog/history links during retention.

Storage is eligible only when the run is done/failed/cancelled/archived, settled at least
the retention age, holds no slot or native worker, has no open decision, uncleaned
review workspace, pending closeout/backlog reconciliation or `keep` tag, is not read
by an unsettled run, and is not on an open PR. Shared paths and admitted task
directories MUST remain available to their owners.

The retention age is `runBundleRetention.runRetentionDays` in that
`run-bundle-retention.json`, default 7 (ADR-039 Amendment 8).
It is a positive number of days; any other value makes every reader of the file
refuse, as an invalid capacity key does, and the pass fails loudly. To keep a
shorter window, for example 3 days, set it next to the other `runBundleRetention`
keys:

```json
{ "runBundleRetention": { "runRetentionDays": 3 } }
```

Each pass reads it when it starts, so no restart is needed. Task pins whose
task directory is gone are removed once they are older than the same age. A run
settles at the later of its completion and archive time.

Every run on an open PR keeps its storage whatever its age. A PR is open when any of
the run's PR identities (its review-session identity, or its number in the project's
repository) is in that repository's live open-PR list, even if the run recorded it
closed. A recorded merge settles it, since a merged PR cannot reopen. A recorded close
settles it only when every open-PR list for the run was read completely. A run whose
PR state is unknown is also kept: its repository's open PRs could not be read, the
list reached the read limit, its PR identity could not be resolved, or it is a
`review-pr` run with no PR identity. A run family shares its members' state, open
before unknown, so a root that never recorded the PR (for example a `dev` run whose
`pr-complete` child carries the PR number) is kept with it. Runs on a closed or merged
PR, and runs with no PR, follow the age rule. A PR opened or reopened during a pass,
and a review whose prior is recorded only after the pass starts, are picked up by the
next pass.

An unsettled run holds what it still reads, whatever the PR state. A follow-up
(`review-pr`, `pr-complete` or `update-branch` with a `parentRunId`) that is not
done, failed, cancelled or archived holds every run of its family, as `getFamilyRuns` lists
it: the parent, the family root and the other members it may inherit task artifacts
from. An in-flight `review-pr` run holds `repeatReviewContext.priorRunId` and
`repeatReviewContext.session.priorRunId`. The pass computes these at its start and
again from the current runs just before it moves each run, so a follow-up or review
dispatched during the pass keeps its sources. A failed reader that is not archived
can be replayed, so it holds them until its own retention age. Once the reader settles, its sources
follow the age rule again. A follow-up dispatched later than that reads the bundle of
every family member with a live run record: the root, the parent and the others.
Members whose record was archived are skipped. If any live member's storage is
archived, writing its task fails and dispatch is refused until the storage of every
such member is restored from its archive manifest (below). Storage purged by
[archive expiry](#archive-expiry) cannot be restored, so that dispatch stays refused.

Eligible task directories, task pins, session archives, local review workspaces,
local native sessions and run bundles MUST move to `FARMSLOT_RUN_ARCHIVE_ROOT`.
The default is `<farm-home>/run-archive`. The configured directory MUST already
exist. The gateway MUST write and sync a probe using its own process permissions
before moving anything. A missing/unwritable root MUST fail loudly and MUST NOT
fall back to deleting. A dry-run changes nothing.

Each run's `Storage archive` link points at `<archive-root>/<run-id>/manifest.json`.
The manifest journals the original absolute source, staging path, archive
destination, store and completion time. Destinations retain the original path
below a unique generation, so restoring a run means moving its archived paths
back to their recorded sources while it is inactive. New generations MUST NOT
overwrite old archive copies. A cross-volume move MUST compare bytes, modes and
symlink targets before removing its source copy. Interrupted staged moves resume;
unstarted moves MUST be rechecked against current ownership. Old retention trash
MUST be archived intact, including its restoration metadata, never purged.

Gateway startup and capture MUST NOT invoke destructive bundle/media GC. Capacity
admission retains its current budget checks. Another node's storage and slot
checkouts remain outside this pass. Automated restore is not part of this change.

### Archive expiry

[ADR-039 Amendment 13](../adr/039-amendment-13-archive-expiry.md).
`runBundleRetention.archiveRetentionDays` defaults to `0`, which keeps archives forever. A
positive number turns expiry on; 30 is the recommended value. A negative or non-numeric value
makes every reader of the settings file refuse.

When on, each hourly turn MUST delete, after the run pass, run storage and orphan slot
scaffolding archived longer ago than that. `run.cleanup` runs the same purge. Its dry run
changes nothing and lists what would go (`archivePurge.purged`, with bytes) and why the rest
stays (`archivePurge.held`). Naming an age previews expiry before turning it on:

```sh
farmslot rpc run.cleanup '{"dryRun":true,"archiveRetentionDays":30}'
```

Without `archiveRetentionDays` the dry run uses the configured value. A real cleanup refuses
the parameter. There is no preview while a bundle store on its own volume is offline, because
opening it then could create the local spool.

The deletion is permanent. An expired archive MUST stay while:

- its run is held by the rules above: unsettled, `keep` tag, open or unknown PR, read
  by an unsettled run, or named by any slot row as its owner, reserved successor or
  unfinished teardown, whichever slot the run records. This is decided under the
  admission locks, in one step with taking the storage out of the archive, and slot rows
  are read once more afterwards: a run that took a slot meanwhile gets its storage back;
- another run held by those rules references the same storage, directly or through a link;
- slot ownership cannot be read. If that happens after the storage was taken out, it MUST go
  back at once; or
- the run store has no record of its run, unless `run.delete` removed that run and left
  a `run-deleted` note beside the manifest.

The manifest MUST stay, with each purged entry marked `purged` and `purgedAt`. Paths are
built from the archive root in use, never from a recorded destination. A run's own archive
includes the usage and availability records of its bundles, and they expire with it. Archives
keyed by something other than a run or slot (`run-bundle-media`, `bundle-records-<UTC hour>`,
housekeeping and native journals) MUST NOT be touched. Sandbox gateways and isolated test run
stores never purge.

Storage taken out but not yet deleted sits beside the manifest as `.purging-<generation>`. If a
gateway stops there, the next purge deletes it when the manifest says `purged`; otherwise it
puts the storage back and decides again, and a dry run lists it. With expiry turned off, no
purge runs and it stays as it is.

### Deleting a run

`farmslot run delete <runId...>` removes ended runs that are not archived, and the retained
bundles only they used. `--dry-run` lists them and changes nothing; without a terminal it
needs `--yes`.

### Stores no run owns

ADR-039 Amendment 9. After the run pass, whether it succeeded or failed, the same
hourly turn MUST handle two gateway stores that no run record owns. Each step runs
even when the other fails.

- Review execution caches (`review-workspace-support`, idle review allocators and
  their native sessions): the pass runs the cleanup `run.cleanup` runs, without a
  dry run. It removes only caches that no run needing execution storage protects
  and that no run record references; reports, task views, archives and retained
  bundles are untouched. These caches are recreatable, so nothing is archived.
- Orphan slot scaffolding: slot release collects scaffolding into
  `.runs/slot-scaffolding/<slot>/<collection>` when no run owns the release, one
  directory per collection named by a UUID. A collection whose `manifest.json`
  (written last) is older than the retention age MUST move to
  `FARMSLOT_RUN_ARCHIVE_ROOT` under the archive key `slot-scaffolding-<slot>`,
  journaled in `<archive-root>/slot-scaffolding-<slot>/manifest.json` exactly as a
  run's storage manifest is, and restored the same way. A collection without
  `manifest.json` is incomplete and stays. Nothing is deleted.

When the archive root is unavailable (an unmounted volume, a failed write probe),
the scaffolding move MUST skip, leave every collection in place, and raise a
`run-retention.scaffolding-archive-skipped` gateway warning with the number of
collections waiting. It MUST NOT fail the pass or the review cache cleanup. A
move that fails part way keeps its journal and its staged `.retention-<generation>`
sibling, which is never taken for a new collection; the run pass resumes it with
the run archives, to the source the journal recorded.

## Public surface and backfill

The experimental public command is:

```sh
farmslot runs bundle retain <runId>
```

`@farmslot/cli` invokes the authenticated `run.bundle.retain` RPC. It uses the
existing run/artifact authorization boundary, accepts a run identity rather than
an actor or destination path, and writes only below gateway-owned retention.
`@farmslot/run-bundle` adds experimental `materializeRunBundle` and
`resolveRunBundleEntry` exports for gateway capture, HTTP reads and export.
They reuse its existing codec, hashing and manifest validation. Protocol owns bundle
references, request/result types, and `decisionArtifactBundleRef`, the shared
decision-snapshot selector used by gateway readers and bundle GC. Existing SDK evidence exports remain the
single evidence model, consumed by both clients and publication.

The command backfills done/failed runs from their existing captured inventory and
still-available task/slot source. It returns the retained digest and explicit
missing/changed-data details. Repeating a successful backfill is idempotent and
requires no node read once the referenced bundle is complete. It does not remap a
run, change source, rerun a recipe, alter registration/claims, resolve a gate or
rewrite an earlier review. It cannot recover bytes already lost before capture.

Changed historical bytes may be retained as an explicitly unverified available
snapshot, preserving the original expected digest and warning. They MUST NOT
replace or satisfy the prior review binding. Export/import remain farmrun v1;
private retention does not bypass existing public-export sanitization or checks.
Protocol/CLI changes use normal additive versioning; `@farmslot/run-bundle` is a
private workspace package. Worker-loaded consumers, if changed, must be released
and verified installed before rollout claims. Seed, reference-only and mirror
imports must materialize target-owned retained references before removing the
unpacked archive; imported references never keep a source-store root binding.

## Required verification

- Change/reuse or disconnect the source slot after capture and review: the same
  report and evidence remain readable with unchanged hashes after gateway restart.
- Mark-reviewed and other metadata transitions leave the pinned bundle unchanged.
- Resolve every client, CLI and publication reader from a bundle with node reads
  forbidden; verify report open under two seconds on a backfilled retained run.
- Fail interrupted/concurrent captures safely; verify shared Run-store/sandbox
  root pairing, stale/foreign references, imports, partial backfill, idempotent
  retries and archival during publish/reference commit.
- Fill the media budget: a new report remains readable; pinned media survives,
  eligible storage becomes archived and metadata/history stays visible.
- Stale reports open with a warning while proof and publication still refuse.
