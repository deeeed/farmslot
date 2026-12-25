import type { PRReviewSubmission, PRRulePreviewItem } from '@farmslot/protocol';

/**
 * Review requests whose last stored read found the PR merged. A merged PR cannot reopen, so the
 * scheduled sweep has nothing left to learn about them. A closed one can, and is not kept here.
 * A later read that says anything else, or an edit of the request or its team, makes it due again.
 */
export class MergedSubmissions {
  private readonly reads = new Map<string, { revision: number; teamRevision: number }>();

  /** `stored` is the request after `result` was applied to it. */
  record(
    stored: PRReviewSubmission,
    teamRevision: number,
    result: { item: PRRulePreviewItem } | { error: string },
  ): void {
    const state = 'item' in result ? result.item.subject.facts.state : undefined;
    // Without a stored refusal, a run claimed the review during the read and nothing was applied.
    if (stored.error && state?.state === 'known' && state.value === 'merged')
      this.reads.set(stored.id, { revision: stored.revision, teamRevision });
    else this.reads.delete(stored.id);
  }

  has({ id, revision }: PRReviewSubmission, teamRevision: number): boolean {
    const read = this.reads.get(id);
    return read?.revision === revision && read.teamRevision === teamRevision;
  }

  /** Forgets requests the sweep no longer visits: cancelled, superseded, started or gone. */
  retain(ids: ReadonlySet<string>): void {
    for (const id of this.reads.keys()) if (!ids.has(id)) this.reads.delete(id);
  }

  get size(): number {
    return this.reads.size;
  }
}
