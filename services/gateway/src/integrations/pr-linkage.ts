// pr-linkage.ts — Unified PR-number discovery + persistence.
// Replaces duplicated findPRNumber / findRunPRNumber helpers and adds structured
// logging + retry on the gh-list fallback that silently failed on PROJ-2947.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import {
  Events,
  githubPullUrl,
  type HumanPublicationAdoptionReceipt,
  monitoredPRKey,
  PR_BOUND_FLOW_TYPES,
  PUBLICATION_ADOPTION_ACTION,
  type Run,
} from '@farmslot/protocol';

import { isFollowUpFlow } from '../family-observability/context.js';
import { attachRunPublication } from '../native-control/session-links.js';
import { refreshRunLinks } from '../run-engine/run-links.js';
import { commitRunPublication, getRun, getRunWithArchived, updateRun } from '../runs/store.js';

import { getBinding, invalidateBinding, setBinding } from './github-bindings-cache.js';
import { github } from './github-client.js';

type BroadcastFn = (event: string, payload: unknown) => void;

let broadcastFn: BroadcastFn = () => {};

export function initPrLinkage(broadcast: BroadcastFn): void {
  broadcastFn = broadcast;
}

// Delays between the 4 attempts: 0s, 5s, 20s, 65s cumulative.
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

function publishedByRun(run: Run, ciRepo: string, pr: Record<string, unknown>): boolean {
  const key = monitoredPRKey({ host: 'github.com', repo: ciRepo, number: pr.number as number });
  return (
    run.prPublications?.some(({ pr: published }) => monitoredPRKey(published) === key) ?? false
  );
}

// `gh pr view/list` report a merged PR as state MERGED. The REST pull payload
// reports `closed` with `merged_at` set instead, so the one caller that reads
// REST normalizes to this shape before asking.
function isMergedPR(pr: Record<string, unknown>): boolean {
  return pr.state === 'MERGED';
}

/**
 * A merged PR is a publication target only when THIS package is what shipped:
 * a publication receipt for it, or its merged head is the head being published.
 *
 * Historical ownership is not enough. A run that reviewed an existing PR at H1,
 * fixed findings to H2, and had H1 merged out from under it would otherwise bind
 * that merged PR through the retained H1 review, push H2 onto its branch and
 * report success while H2 never got a PR of its own.
 */
function shippedThisPackage(
  run: Run,
  ciRepo: string,
  pr: Record<string, unknown>,
  publicationHeadSha?: string | null,
): boolean {
  if (publishedByRun(run, ciRepo, pr)) return true;
  return (
    typeof publicationHeadSha === 'string' &&
    publicationHeadSha.length > 0 &&
    pr.headRefOid === publicationHeadSha
  );
}

function canBindPR(
  run: Run,
  ciRepo: string,
  pr: Record<string, unknown>,
  options?: { excludeMerged?: boolean; publicationHeadSha?: string | null },
): boolean {
  // TAT-4644: branch names are deterministic, so a reused branch still carries
  // its old merged PR. Publication opens its own PR instead of pushing the
  // approved head onto that branch, unless this very package is what merged.
  const mergedTarget = options?.excludeMerged === true && isMergedPR(pr);
  if (pr.state !== 'CLOSED' && !mergedTarget) return true;
  const bindable = mergedTarget
    ? shippedThisPackage(run, ciRepo, pr, options?.publicationHeadSha)
    : ownedByRun(run, ciRepo, pr);
  if (mergedTarget && !bindable) {
    console.log(
      `[pr-linkage] skipping merged PR #${String(pr.number)} runId=${run.id.slice(0, 8)} branch=${run.branch ?? '<empty>'}`,
    );
  }
  return bindable;
}

function ownedByRun(run: Run, ciRepo: string, pr: Record<string, unknown>): boolean {
  if (publishedByRun(run, ciRepo, pr)) return true;
  if (!pr.headRefOid) return false;
  const oid = pr.headRefOid as string;
  if (
    oid === run.reviewResult?.reviewSnapshot?.headSha ||
    run.decisions.some(
      ({ payload }) =>
        payload?.kind === 'ready' &&
        (payload.headSha === oid || payload.prPackage?.headSha === oid),
    )
  )
    return true;
  return (run.engineState?.publishGate?.reviews ?? []).some(
    (review) =>
      review.reviewSnapshot?.headSha === oid ||
      review.reviewedHeadSha === oid ||
      review.attempts?.some((attempt) => attempt.reviewSnapshot?.headSha === oid),
  );
}

export async function findPRNumber(
  run: Run,
  ciRepo: string,
  options?: { noRetry?: boolean; excludeMerged?: boolean; publicationHeadSha?: string | null },
): Promise<number | null> {
  // 1. ticketOrPr may encode the PR number. For follow-up flows
  //    (review-pr / pr-complete / update-branch) the dispatch validator guarantees
  //    it's a PR ref — trust it directly. For fix-bug / new-feature / dev the
  //    same `owner/repo#N` shape can come from a GitHub issue URL (see
  //    normalizeTicketRef), so we verify via `gh api /repos/.../pulls/N`
  //    before treating the number as a PR.
  const ref = run.ticketOrPr.match(/^([^/#\s]+\/[^/#\s]+)#(\d+)$/);
  if (ref) {
    const [, refRepo, refNumStr] = ref;
    const refNum = parseInt(refNumStr, 10);
    if (isFollowUpFlow(run.flowType)) return refNum;
    if (refRepo === ciRepo) {
      try {
        const verify = await github.rest<{
          number?: number;
          state?: string;
          merged_at?: string | null;
          head?: { sha?: string };
        }>('GET', `repos/${refRepo}/pulls/${refNum}`);
        if (verify.number === refNum) {
          // A dev / fix-bug run can be dispatched with a merged PR URL as its
          // context. Publication must not push its work onto that PR.
          if (!options?.excludeMerged) return refNum;
          const candidate = {
            number: refNum,
            state: verify.merged_at
              ? 'MERGED'
              : String(verify.state ?? '').toLowerCase() === 'closed'
                ? 'CLOSED'
                : 'OPEN',
            headRefOid: verify.head?.sha,
            mergedAt: verify.merged_at ?? null,
          };
          if (canBindPR(run, ciRepo, candidate, options)) return refNum;
        }
      } catch (err) {
        console.warn(
          `[pr-linkage] gh api verify failed runId=${run.id.slice(0, 8)} pr=${refNum}: ${(err as Error).message.slice(0, 200)}`,
        );
      }
    }
  }

  // 2. Worker-written TASK.md marker.
  if (run.taskFile && existsSync(run.taskFile)) {
    let marked: number | null = null;
    try {
      const content = await readFile(run.taskFile, 'utf-8');
      const m = content.match(/PR_NUMBER:\s*(\d+)/);
      if (m) marked = parseInt(m[1], 10);
    } catch (err) {
      console.warn(
        `[pr-linkage] TASK.md read failed runId=${run.id.slice(0, 8)}: ${(err as Error).message}`,
      );
    }
    if (marked !== null) {
      if (!options?.excludeMerged) return marked;
      // Publication revalidates the marker for the same reason it revalidates a
      // saved PR number, and an unavailable read stops it rather than falling
      // through to discovery and creating a duplicate.
      const marker = await github.prView(ciRepo, marked, ['number', 'state', 'headRefOid'], {
        force: true,
      });
      if (canBindPR(run, ciRepo, marker, options)) return marked;
    }
  }

  // Discovery can have persisted a historical same-branch PR before this check
  // existed. Revalidate it too, so a finalize retry can create the run's own PR.
  if (run.prNumber && run.prNumber > 0) {
    // An unavailable saved-PR read must stop publication, never create a duplicate.
    const linked = await github.prView(ciRepo, run.prNumber, ['number', 'state', 'headRefOid'], {
      force: true,
    });
    if (canBindPR(run, ciRepo, linked, options)) return run.prNumber;
  }

  // 3. gh pr list --head <branch> with exponential backoff (4 attempts, 5s/15s/45s).
  if (!run.branch) {
    console.warn(`[pr-linkage] findPRNumber miss runId=${run.id.slice(0, 8)} branch=<empty>`);
    return null;
  }

  // Short-circuit via disk-backed bindings cache (survives gateway restart).
  // Branch names are deterministic (buildSmartBranch), so a reused branch can
  // keep pointing at an old merged/closed PR. Revalidate before trusting.
  const cached = getBinding(run.branch, ciRepo);
  if (cached !== null) {
    try {
      const verify = await github.rest<{ state?: string; head?: { ref?: string } }>(
        'GET',
        `repos/${ciRepo}/pulls/${cached}`,
      );
      if (verify.state === 'open' && verify.head?.ref === run.branch) return cached;
      console.log(
        `[pr-linkage] invalidating stale cache runId=${run.id.slice(0, 8)} branch=${run.branch} prNumber=${cached} state=${verify.state ?? '?'} head=${String(verify.head?.ref ?? '?')}`,
      );
      invalidateBinding(run.branch, ciRepo);
    } catch (err) {
      console.warn(
        `[pr-linkage] gh api verify cached PR #${cached} failed runId=${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
      );
      invalidateBinding(run.branch, ciRepo);
    }
  }

  const totalAttempts = options?.noRetry ? 1 : RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
    }
    // Retries force-refresh so a negative cache hit doesn't poison the retry window.
    const force = attempt > 0;
    try {
      const prs = await github.prListFields(
        ciRepo,
        ['number', 'state', 'headRefOid'],
        { head: run.branch, limit: 1 },
        { force },
      );
      if (prs.length > 0) {
        setBinding(run.branch, ciRepo, prs[0].number as number);
        return prs[0].number as number;
      }
    } catch (err) {
      console.warn(
        `[pr-linkage] gh pr list attempt ${attempt + 1}/${totalAttempts} failed runId=${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
      );
    }
  }
  // Open-PR search exhausted: the PR may have merged (or been closed) before
  // linkage ran — e.g. an operator merged out-of-band while the run sat at a
  // gate. Fall back to all states once so recovery paths can still link it.
  try {
    const prs = await github.prListFields(
      ciRepo,
      ['number', 'state', 'headRefOid'],
      { head: run.branch, state: 'all', limit: 1 },
      { force: true },
    );
    const pr = prs[0];
    if (pr && canBindPR(run, ciRepo, pr, options)) {
      setBinding(run.branch, ciRepo, pr.number as number);
      return pr.number as number;
    }
  } catch (err) {
    console.warn(
      `[pr-linkage] gh pr list --state all fallback failed runId=${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
    );
  }
  console.warn(`[pr-linkage] findPRNumber miss runId=${run.id.slice(0, 8)} branch=${run.branch}`);
  return null;
}

/**
 * One-shot probe for a MERGED PR on the run's branch. Used by the publication
 * gate to detect out-of-band merges (work shipped while the run sat at the
 * gate) so the operator can close-as-shipped instead of re-reviewing.
 */
const MERGED_PR_PROBE_TIMEOUT_MS = 15_000;

export async function findMergedPRNumber(
  run: Run,
  ciRepo: string,
  publicationHeadSha?: string | null,
  options?: { onProbeError?: 'null' | 'throw' },
): Promise<number | null> {
  if (!run.branch) return null;
  try {
    const prs = await withProbeTimeout(
      github.prListFields(
        ciRepo,
        ['number', 'state', 'headRefOid'],
        { head: run.branch, state: 'merged', limit: 1 },
        {
          force: true,
        },
      ),
    );
    const pr = prs[0];
    if (!pr) return null;
    // A reused branch name keeps its old merged PR, and close-as-shipped is the
    // gate's primary action: offering it for a historical merge would mark the
    // run shipped against work it never did and leave its own commits without
    // a PR (TAT-4644). Only this package's own shipment counts as shipped;
    // externally shipped work at an unreviewed head goes through
    // `run adopt-published-pr` instead.
    if (!shippedThisPackage(run, ciRepo, pr, publicationHeadSha)) {
      console.log(
        `[pr-linkage] merged PR #${String(pr.number)} is not this run's shipment runId=${run.id.slice(0, 8)} branch=${run.branch}`,
      );
      return null;
    }
    return pr.number as number;
  } catch (err) {
    // The gate treats an unreachable probe as "no out-of-band merge" and still
    // offers review and publication. A caller that is about to RECORD what
    // shipped cannot: unknown is not the same as nothing, so it asks to throw
    // and stays retryable instead of settling the run on a guess.
    if (options?.onProbeError === 'throw') throw err;
    console.warn(
      `[pr-linkage] merged-PR probe failed runId=${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
    );
    return null;
  }
}

/**
 * Whether the run's saved PR number is stale discovery linkage: a MERGED PR
 * that this package did not ship.
 *
 * An earlier gate persists the number its probe proved and never replaces it,
 * so the field outlives the head it was proved against. Left in place it is not
 * merely wrong but blocking: `adopt-published-pr` refuses a different number
 * ("The run already links a different PR"), so the operator cannot record what
 * actually shipped. An OPEN saved PR is live publication state, never stale.
 */
export async function mergedLinkIsStale(
  run: Run,
  ciRepo: string,
  publicationHeadSha?: string | null,
): Promise<boolean> {
  if (!run.prNumber || run.prNumber <= 0) return false;
  const saved = await github.prView(ciRepo, run.prNumber, ['number', 'state', 'headRefOid'], {
    force: true,
  });
  if (!isMergedPR(saved)) return false;
  return !shippedThisPackage(run, ciRepo, saved, publicationHeadSha);
}

function withProbeTimeout<T>(probe: Promise<T>): Promise<T> {
  return Promise.race([
    probe,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`merged-PR probe timed out after ${MERGED_PR_PROBE_TIMEOUT_MS}ms`)),
        MERGED_PR_PROBE_TIMEOUT_MS,
      ).unref?.(),
    ),
  ]);
}

export async function persistRunPrNumber(runId: string, prNumber: number): Promise<void> {
  const current = getRun(runId);
  if (!current) return;
  if (current.prNumber === prNumber) return;
  updateRun(runId, { prNumber });
  // Recompute external links (PR / Issue) — completion may have saved
  // links before the PR existed, so the stale array would hide the new
  // linkage from the UI until the next ticketData change.
  await refreshRunLinks(runId);
  broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
  console.log(`[pr-linkage] linked run ${runId.slice(0, 8)} -> PR #${prNumber}`);
}

/** Called by publication paths, never by mere PR discovery or review intake. */
export async function recordRunPRPublication(
  runId: string,
  repo: string,
  number: number,
  options: {
    gate?: Partial<NonNullable<NonNullable<Run['engineState']>['publishGate']>>;
    adoption?: HumanPublicationAdoptionReceipt;
    assertCurrent?: (run: Run) => void;
    onProjectionFailure?: (error: unknown) => void;
  } = {},
): Promise<Run | undefined> {
  const run = await getRunWithArchived(runId);
  if (!run || PR_BOUND_FLOW_TYPES.has(run.flowType) || run.completionPolicy === 'artifact-only')
    return;
  const pr = { host: 'github.com', repo, number };
  const committed = await commitRunPublication(
    runId,
    (current) => {
      const prior = current.engineState?.publishGate?.humanPublicationAdoption;
      if (
        prior &&
        (prior.repository.toLowerCase() !== repo.toLowerCase() ||
          prior.prNumber !== number ||
          (options.adoption && prior.headSha !== options.adoption.headSha))
      )
        throw new Error('Conflicting human publication adoption');
      const publications = current.prPublications ?? [];
      const adoption = prior ?? options.adoption;
      return {
        prNumber: number,
        links: [
          ...(current.links ?? []).filter((link) => link.label.toLowerCase() !== 'pr'),
          { label: 'PR', url: githubPullUrl({ repo, number }) },
        ],
        prPublications: publications.some(
          (entry) => monitoredPRKey(entry.pr) === monitoredPRKey(pr),
        )
          ? publications
          : [...publications, { pr, publishedAt: adoption?.adoptedAt ?? new Date().toISOString() }],
        ...(options.gate || adoption
          ? {
              publishGate: {
                ...current.engineState?.publishGate,
                ...options.gate,
                prNumber: number,
                ...(adoption
                  ? {
                      humanPublicationAdoption: adoption,
                      publicationStatus: adoption.publicationStatus,
                      publicationTarget: adoption.observedDraft
                        ? ('draft' as const)
                        : ('ready' as const),
                    }
                  : {}),
              },
            }
          : {}),
        ...(!current.archivedAt && adoption?.priorGate?.decisionId
          ? {
              decisions: current.decisions.map((decision) =>
                decision.id === adoption.priorGate!.decisionId && !decision.resolvedAt
                  ? {
                      ...decision,
                      resolvedAt: adoption.adoptedAt,
                      resolvedAction: PUBLICATION_ADOPTION_ACTION,
                      ...(adoption.match
                        ? {
                            publicationAdoption: {
                              receiptId: adoption.id,
                              match: adoption.match,
                              reason: adoption.reason,
                            },
                          }
                        : {}),
                    }
                  : decision,
              ),
            }
          : {}),
      };
    },
    options.assertCurrent,
  );
  // Historical updates must not re-enter live execution/backlog event projections.
  if (!committed.archivedAt) {
    try {
      broadcastFn(Events.RUN_UPDATED, { run: committed });
    } catch (error) {
      // The publication is durable. Adoption exposes this effect failure and retries its projection.
      if (!options.onProjectionFailure) throw error;
      options.onProjectionFailure(error);
    }
  }
  try {
    attachRunPublication(runId, pr);
  } catch (error) {
    // Session links are a derived projection of the durable publication; never fail it.
    if (options.onProjectionFailure) options.onProjectionFailure(error);
    else console.warn(`[session-links] publication link failed for ${runId}: ${String(error)}`);
  }
  return committed;
}
