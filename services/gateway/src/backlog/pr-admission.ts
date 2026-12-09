import {
  canRunConcurrentlyOnSameTicket,
  hasUnsettledRunExecution,
  monitoredPRKey,
  parseGitHubPullUrl,
  parseGitHubRef,
  PR_BOUND_FLOW_TYPES,
  type PRExecutionChoice,
  type QueueItem,
  type Run,
  type RunCreateParams,
} from '@farmslot/protocol';

export type PRQueuePreparation =
  | { ready: false; reason: string }
  | {
      ready: true;
      choices: PRExecutionChoice[];
      /** Pin intent of the declared execution policy, before admission filtered `choices`. */
      pinnedSlotSelection: boolean;
    };

/**
 * ADR-054: a declared execution policy naming exactly one slot is an operator pin.
 * Pass the declared choices; admission filtering or reviewer retention can leave one
 * slot without the operator pinning it.
 */
export function isPinnedPRExecution(declared: readonly PRExecutionChoice[]): boolean {
  return new Set(declared.flatMap((choice) => (choice.slotId ? [choice.slotId] : []))).size === 1;
}
export interface PRQueueAdmissionHooks {
  prepare(item: QueueItem): Promise<PRQueuePreparation>;
  refreshBeforeCreate(item: QueueItem): Promise<void>;
  assertCurrent(item: QueueItem): void;
  created(item: QueueItem, run: Run): Promise<void>;
}

const handlers = new Map<'review' | 'repair', PRQueueAdmissionHooks>();

export function initPRQueueAdmission(
  kind: 'review' | 'repair',
  value: PRQueueAdmissionHooks,
): void {
  handlers.set(kind, value);
}
export function preparePRQueueAdmission(item: QueueItem): Promise<PRQueuePreparation> {
  const hooks = item.prWork ? handlers.get(item.prWork.kind) : undefined;
  if (!hooks)
    return Promise.resolve({ ready: false, reason: 'PR automation admission is not initialized' });
  return hooks.prepare(item);
}
export async function refreshPRQueueAdmission(item: QueueItem): Promise<void> {
  if (!item.prWork) return;
  const hooks = handlers.get(item.prWork.kind);
  if (!hooks) throw new Error('PR automation admission is not initialized');
  await hooks.refreshBeforeCreate(item);
}
export function assertPRQueueAdmission(item: QueueItem): void {
  if (!item.prWork) return;
  const hooks = handlers.get(item.prWork.kind);
  if (!hooks) throw new Error('PR automation admission is not initialized');
  hooks.assertCurrent(item);
}
export async function recordPRQueueRun(item: QueueItem, run: Run): Promise<void> {
  if (!item.prWork) return;
  const hooks = handlers.get(item.prWork.kind);
  if (!hooks) throw new Error('PR automation admission is not initialized');
  await hooks.created(item, run);
}

export function runOwnsPR(
  run: Run,
  pr: NonNullable<QueueItem['prWork']>['pr'],
  mappedProject?: string,
): boolean {
  if (!hasUnsettledRunExecution(run)) return false;
  if (run.prWork) return monitoredPRKey(run.prWork.pr) === monitoredPRKey(pr);
  if (
    run.prPublications?.some((publication) => monitoredPRKey(publication.pr) === monitoredPRKey(pr))
  )
    return true;
  const matches = (ref: ReturnType<typeof parseGitHubRef>) =>
    Boolean(
      ref &&
      pr.host.toLowerCase() === 'github.com' &&
      ref.repo.toLowerCase() === pr.repo.toLowerCase() &&
      ref.number === pr.number,
    );
  const ref =
    PR_BOUND_FLOW_TYPES.has(run.flowType) || run.flowType === 'qa'
      ? (parseGitHubRef(run.ticketOrPr) ?? parseGitHubPullUrl(run.ticketOrPr))
      : null;
  if (ref) return matches(ref);
  const links = (run.links ?? [])
    .map((link) => parseGitHubPullUrl(link.url))
    .filter((link) => link !== null);
  if (links.some(matches)) return true;
  // The configured project maps to this repository. Use the number only while no
  // canonical binding is available, rather than colliding with an explicit different repo.
  return (
    links.length === 0 &&
    Boolean(mappedProject && run.project === mappedProject && run.prNumber === pr.number)
  );
}

export function isParallelReadOnlyPRPair(
  a: Pick<Run, 'project' | 'flowType'>,
  b: Pick<Run, 'project' | 'flowType'>,
): boolean {
  return a.project === b.project && canRunConcurrentlyOnSameTicket(a.flowType, b.flowType);
}

export function runBlocksPRWork(
  run: Run,
  item: Pick<QueueItem, 'project' | 'flowType'>,
  pr: NonNullable<QueueItem['prWork']>['pr'],
): boolean {
  return !isParallelReadOnlyPRPair(item, run) && runOwnsPR(run, pr, item.project);
}

export function queueItemBlocksPRWork(
  entry: QueueItem,
  item: Pick<QueueItem, 'id' | 'project' | 'flowType'>,
  pr: NonNullable<QueueItem['prWork']>['pr'],
): boolean {
  return Boolean(
    entry.id !== item.id &&
    entry.status === 'dispatching' &&
    entry.prWork &&
    !isParallelReadOnlyPRPair(item, entry) &&
    monitoredPRKey(entry.prWork.pr) === monitoredPRKey(pr),
  );
}

/** Protect the inverse race too: manual/internal run creation cannot overtake active automation. */
export function assertNoAutomatedPRConflict(params: RunCreateParams, runs: Run[]): void {
  const ref =
    PR_BOUND_FLOW_TYPES.has(params.flowType) || params.flowType === 'qa'
      ? (parseGitHubRef(params.ticketOrPr) ?? parseGitHubPullUrl(params.ticketOrPr))
      : null;
  if (!ref && params.prNumber === undefined) return;
  for (const run of runs) {
    if (!run.prWork || !hasUnsettledRunExecution(run)) continue;
    if (isParallelReadOnlyPRPair(params, run)) continue;
    const sameRef =
      ref &&
      ref.repo.toLowerCase() === run.prWork.pr.repo.toLowerCase() &&
      ref.number === run.prWork.pr.number;
    const sameProjectPR =
      !ref && params.project === run.project && params.prNumber === run.prWork.pr.number;
    if (sameRef || sameProjectPR) throw new Error(`PR execution is owned by run ${run.id}`);
  }
}

export function assertPRReviewWorktreeHead(
  run: Run | undefined | null,
  headSha: string | null,
): void {
  if (run?.prWork?.kind !== 'review') return;
  if (!headSha || headSha !== run.prWork.headSha)
    throw new Error(
      'PR head changed before review dispatch; reconcile the review intent before starting a worker',
    );
}

/** All revival paths share updateRun, including replay, retry and restart recovery. */
export function assertPRRunActivation(run: Run, others: Run[]): void {
  const active = others.filter((item) => item.id !== run.id);
  for (const owner of active) {
    if (
      owner.prWork &&
      hasUnsettledRunExecution(owner) &&
      !isParallelReadOnlyPRPair(run, owner) &&
      runOwnsPR(run, owner.prWork.pr, owner.project)
    )
      throw new Error(`PR execution is owned by run ${owner.id}`);
  }
  if (run.prWork) {
    const owner = active.find(
      (item) =>
        !isParallelReadOnlyPRPair(run, item) && runOwnsPR(item, run.prWork!.pr, run.project),
    );
    if (owner) throw new Error(`PR execution is owned by run ${owner.id}`);
  }
}
