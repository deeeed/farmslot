# ADR-039 Amendment 13: opt-in run archive expiry

**Date:** 2027-01-01

**Status:** Accepted by Arthur, 2027-01-01.
**Amends:** [ADR-039](039-run-portable-bundles.md), Amendments 3 and 8.
**Specification:** [Archive expiry](../reference/retained-run-artifacts.md#archive-expiry).

## Decision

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

## Rationale and consequences

On 2027-01-01 macpro held 136 GB across 2,417 archived runs. The deletion cannot be undone, and
the archive holds the transcripts Amendment 10 exports as training data, so expiry is a choice
each operator makes. A farm that opts in exports its traces before they reach the age limit, or
sets a longer one.

A run whose archive was purged keeps its record, links and episode. It cannot be restored or
continued from its old task directory. Bundle media, housekeeping and record archives are read
through retained bundles and are not purged.
