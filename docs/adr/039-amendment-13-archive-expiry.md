# ADR-039 Amendment 13: expired run archives are deleted

**Date:** 2026-12-31

**Status:** Proposed. Ships off: nothing is purged until Arthur accepts this amendment and sets a
positive `archiveRetentionDays`, because the deletion is permanent.
**Amends:** [ADR-039](039-run-portable-bundles.md), Amendments 3 and 8.
**Specification:** [Archive expiry](../reference/retained-run-artifacts.md#archive-expiry).

## Decision

Amendment 3 moves settled run storage to the run archive and nothing removes it from there, so
the archive only grows. Two changes bound it:

- a `failed` run counts as settled without being archived first, as `done` and `cancelled` runs
  already do. Until its retention age it still holds the storage it inherits, because an operator
  can replay it. A refused completion that still owns its worker is not settled; and
- storage archived more than `runBundleRetention.archiveRetentionDays` ago (default `0`, which keeps
  it forever) is deleted by the hourly retention turn and by `run.cleanup`.

The purge asks the same questions as Amendment 8's hold, under the same admission locks, and takes
the storage out of the archive in the same step as the answer. It then asks once more, and puts the
storage back if a run took its slot meanwhile. An archive stays while its run is unsettled, tagged `keep`, on an open or
unreadable PR, read by an unsettled follow-up or holding its slot, and while a held run references
the same storage. An archive whose run has no record stays as well, unless `run.delete` marked it:
a missing record can also mean the gateway reads the wrong run store.

This narrows Amendment 3: run records are still never deleted by retention, and the archive
manifest stays with each purged entry marked, but the archived bytes no longer live forever.

## Rationale and consequences

A run whose archive was purged keeps its record, links and episode, and cannot be restored or
continued from its old task directory. Transcripts kept for Amendment 10 go with the archive, so a
farm that exports training data exports before the archive expires or raises the setting. Bundle
media, housekeeping and record archives are read through retained bundles and are not purged here.
