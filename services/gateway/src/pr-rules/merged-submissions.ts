import type { PRReviewSubmission, PRRuleSubject } from '@farmslot/protocol';

import type { PRRuleStore } from './store.js';
import { submissionAwaitsStart } from './submissions.js';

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

  /** The current request, if its stored refusal still comes from a remembered read. */
  find(store: PRRuleStore, ownerId: string, id: string): PRReviewSubmission | undefined {
    const current = store.submission(id, ownerId);
    if (!submissionAwaitsStart(current, store)) return undefined;
    const team = store.team(current.request.teamId, ownerId);
    const read = this.reads.get(id);
    return current.error &&
      read?.revision === current.revision &&
      read.teamRevision === team.revision
      ? current
      : undefined;
  }

  /** Forgets requests that ended, started or are gone. */
  prune(store: PRRuleStore): void {
    const submissions = store.snapshot((data) => data.submissions ?? []);
    const waiting = submissions.filter((submission) => submissionAwaitsStart(submission, store));
    const ids = new Set(waiting.map(({ id }) => id));
    for (const id of this.reads.keys()) if (!ids.has(id)) this.reads.delete(id);
  }

  get size(): number {
    return this.reads.size;
  }
}
