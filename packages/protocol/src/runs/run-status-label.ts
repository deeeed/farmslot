import type { RunStepDisplayStatus } from '../contracts/run-lifecycle-view.js';
import type { RunStatus } from '../contracts/runs.js';
import type { TaskStepStatus } from '../contracts/task.js';

export const RUN_STATUS_LABELS: Partial<Record<RunStatus, string>> = {
  created: 'Created',
  grading: 'Grading',
  'writing-task': 'Writing task',
  'slot-finding': 'Finding slot',
  preparing: 'Preparing',
  dispatching: 'Dispatching',
  monitoring: 'Monitoring',
  reviewing: 'Reviewing',
  fixing: 'Fixing',
  'review-failed': 'Review failed',
  reconciling: 'Reconciling',
  completing: 'Completing',
  'human-gating': 'Awaiting review',
  'needs-decision': 'Needs decision',
  'ci-watching': 'CI watch',
  paused: 'Paused',
  blocked: 'Blocked',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** Human-readable display label for a run lifecycle status. */
export function formatRunStatusLabel(status: RunStatus): string {
  return RUN_STATUS_LABELS[status] ?? status.replace(/-/g, ' ');
}

/** Symbol prefix for run step and checklist item statuses in native progress strips. */
export function runStepStatusMark(status: RunStepDisplayStatus | TaskStepStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'running':
      return '●';
    case 'failed':
      return '✕';
    case 'blocked':
      return '!';
    case 'skipped':
      return '–';
    default:
      return '○';
  }
}
