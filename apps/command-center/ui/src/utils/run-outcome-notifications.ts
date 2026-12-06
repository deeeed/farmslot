import type { NotificationCategory, Run, RunListRow, RunStatus } from '@farmslot/protocol';

export interface RunOutcomeTransition {
  id: string;
  runId: string;
  slotId?: string;
  category: Extract<NotificationCategory, 'runCompleted' | 'runFailed'>;
  title: string;
  body: string;
  route: string;
}

type RunOutcomeSubject = Pick<RunListRow, 'id' | 'status' | 'flowType' | 'ticketOrPr' | 'slotId'>;

const MAX_NOTIFIED_IDS = 200;
const MAX_TRACKED_STATUSES = 500;

function isOutcomeStatus(status: RunStatus): status is 'done' | 'failed' {
  return status === 'done' || status === 'failed';
}

function buildOutcomeTransition(run: RunOutcomeSubject): RunOutcomeTransition | null {
  if (!isOutcomeStatus(run.status)) return null;
  const failed = run.status === 'failed';
  const subject = run.ticketOrPr?.trim() || run.id;
  const flow = run.flowType?.trim();
  return {
    id: `run-outcome:${run.id}:${run.status}`,
    runId: run.id,
    slotId: run.slotId || undefined,
    category: failed ? 'runFailed' : 'runCompleted',
    title: failed ? 'Run failed' : 'Run completed',
    body: flow ? `${flow}: ${subject}` : subject,
    route: `#run/${encodeURIComponent(run.id)}`,
  };
}

/**
 * Tracks live transitions of runs into `done` or `failed` without firing on
 * initial hydration snapshots or history pagination loads.
 */
export class RunOutcomeTracker {
  private owner?: string;
  private hydrated = false;
  private statuses = new Map<string, RunStatus>();
  private notifiedIds = new Set<string>();

  setOwner(owner?: string): void {
    if (owner === this.owner) return;
    this.owner = owner;
    this.hydrated = false;
    this.statuses.clear();
    this.notifiedIds.clear();
  }

  private markNotified(id: string): boolean {
    if (this.notifiedIds.has(id)) return false;
    this.notifiedIds.add(id);
    if (this.notifiedIds.size > MAX_NOTIFIED_IDS) {
      const oldest = this.notifiedIds.values().next().value;
      if (oldest) this.notifiedIds.delete(oldest);
    }
    return true;
  }

  private recordStatus(runId: string, status: RunStatus): void {
    // Refresh insertion order so recently seen runs stay retained when trimming.
    if (this.statuses.has(runId)) {
      this.statuses.delete(runId);
    }
    this.statuses.set(runId, status);
    if (this.statuses.size > MAX_TRACKED_STATUSES) {
      const oldest = this.statuses.keys().next().value;
      if (oldest) this.statuses.delete(oldest);
    }
  }

  observe(
    owner: string | undefined,
    runs: readonly RunOutcomeSubject[],
    ready: boolean,
  ): RunOutcomeTransition[] {
    if (!owner || owner !== this.owner || !ready) return [];

    if (!this.hydrated) {
      for (const run of runs) {
        this.recordStatus(run.id, run.status);
      }
      this.hydrated = true;
      return [];
    }

    const transitions: RunOutcomeTransition[] = [];
    for (const run of runs) {
      const prev = this.statuses.get(run.id);
      this.recordStatus(run.id, run.status);
      if (!isOutcomeStatus(run.status)) {
        // A resumed or retried run can fire again when it next reaches a terminal outcome.
        this.notifiedIds.delete(`run-outcome:${run.id}:done`);
        this.notifiedIds.delete(`run-outcome:${run.id}:failed`);
      } else if (prev !== undefined && !isOutcomeStatus(prev)) {
        const transition = buildOutcomeTransition(run);
        if (transition && this.markNotified(transition.id)) {
          transitions.push(transition);
        }
      }
    }
    return transitions;
  }

  recordLiveCompletedEvent(
    owner: string | undefined,
    run: Pick<Run, 'id' | 'status' | 'flowType' | 'ticketOrPr' | 'slotId'>,
  ): RunOutcomeTransition | null {
    if (!owner || owner !== this.owner) return null;
    this.recordStatus(run.id, run.status);
    const transition = buildOutcomeTransition(run);
    if (!transition || !this.markNotified(transition.id)) return null;
    return transition;
  }
}
