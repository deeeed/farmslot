import type { PRReviewSubmission, PRRuleSubject } from '@farmslot/protocol';

/**
 * Review requests refused by a complete read that found the PR merged. A merged PR cannot reopen,
 * so scheduled checks have nothing left to learn about them. A closed one can, and is not kept.
 * A later read that says anything else, an edit of the request or its team, or a store reload
 * makes the request due again.
 */
export class MergedSubmissions {
  private readonly reads = new Map<string, { revision: number; teamRevision: number }>();

  /** `stored` is the request after the read was applied to it; `subject` is what the read saw. */
  record(stored: PRReviewSubmission, teamRevision: number, subject?: PRRuleSubject): void {
    const state = subject?.facts.state;
    // Without a stored refusal, a run claimed the review during the read and nothing was applied.
    if (stored.error && state?.state === 'known' && state.value === 'merged')
      this.reads.set(stored.id, { revision: stored.revision, teamRevision });
    else this.reads.delete(stored.id);
  }

  has({ id, revision, error }: PRReviewSubmission, teamRevision: number): boolean {
    const read = this.reads.get(id);
    return !!error && read?.revision === revision && read.teamRevision === teamRevision;
  }

  /** Forgets every request not listed: ended, started or gone. */
  retain(submissions: readonly PRReviewSubmission[]): void {
    const ids = new Set(submissions.map(({ id }) => id));
    for (const id of this.reads.keys()) if (!ids.has(id)) this.reads.delete(id);
  }

  clear(): void {
    this.reads.clear();
  }

  get size(): number {
    return this.reads.size;
  }
}
