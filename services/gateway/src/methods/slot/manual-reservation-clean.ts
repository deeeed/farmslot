import {
  DEFAULT_BRANCH,
  isSlotRefreshStaleBranch,
  type ProjectConfig,
  SLOT_LIFECYCLE,
  type SlotCleanupResult,
} from '@farmslot/protocol';

import { execOnSlot, SLOT_PHASE_RELEASING, type SlotVars } from '../../core/index.js';
import { shellQuote } from '../../core/tmux.js';
import {
  isManualReservationActive,
  manualReservationFromRow,
} from '../../fleet/manual-reservation.js';
import { loadProjectConfig, statusRowLifecycle } from '../../fleet/state.js';

export function canClaimSlotRowManually(row: Readonly<Record<string, unknown>>): boolean {
  if (row.enabled === false) return false;
  if (isManualReservationActive(row)) return false;
  if (row.current_run_id || row.handoff_run_id || row.cleanup_run_id) return false;
  if (row.phase === SLOT_PHASE_RELEASING) return false;
  if (row.agent === 'working') return false;
  return statusRowLifecycle(row).lifecycle === SLOT_LIFECYCLE.ready;
}

export function explainManualClaimRefusal(
  slotId: string,
  row: Readonly<Record<string, unknown>> | null,
): string {
  if (!row) return `Slot ${slotId} is not ready for a manual session`;
  if (row.enabled === false) return `Slot ${slotId} is disabled`;
  const existing = manualReservationFromRow(row);
  if (existing) {
    return `Slot ${slotId} is already reserved by manual session ${existing.sessionId}`;
  }
  if (typeof row.current_run_id === 'string' && row.current_run_id) {
    return `Slot ${slotId} is currently occupied by run ${row.current_run_id}`;
  }
  if (typeof row.handoff_run_id === 'string' && row.handoff_run_id) {
    return `Slot ${slotId} is reserved for handoff to run ${row.handoff_run_id}`;
  }
  if (row.phase === SLOT_PHASE_RELEASING) {
    return `Slot ${slotId} is currently releasing`;
  }
  if (row.agent === 'working') {
    return `Slot ${slotId} has an active working agent`;
  }
  const { lifecycle, phase } = statusRowLifecycle(row);
  if (lifecycle !== SLOT_LIFECYCLE.ready) {
    return `Slot ${slotId} is ${lifecycle}${phase ? ` (${phase})` : ''}, not ready`;
  }
  return `Slot ${slotId} is not available for a manual session`;
}

export interface WorkingTreeCleanCheckResult {
  clean: boolean;
  detail?: string;
}

export interface WorkspaceCleanCheckDeps {
  execOnSlot?: typeof execOnSlot;
  loadProjectConfig?: (projectName: string) => Promise<ProjectConfig | null>;
}

async function checkBaselineBranchAndAhead(
  vars: SlotVars,
  quotedRepo: string,
  row: Readonly<Record<string, unknown>>,
  runCmd: typeof execOnSlot,
  readProject: (projectName: string) => Promise<ProjectConfig | null>,
): Promise<WorkingTreeCleanCheckResult> {
  const project = await readProject(vars.projectName).catch((err) => {
    console.warn(
      `[slot.releaseManual] project config read failed for ${vars.projectName}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  });
  const defaultBranch = project?.defaultBranch || DEFAULT_BRANCH;
  const branchResult = await runCmd(vars, `git -C ${quotedRepo} rev-parse --abbrev-ref HEAD`, {
    timeout: 15_000,
  });
  if (branchResult.exitCode !== 0) {
    return {
      clean: false,
      detail: (
        branchResult.stderr ||
        branchResult.stdout ||
        'Could not determine git branch'
      ).trim(),
    };
  }
  const branch = branchResult.stdout.trim();
  const isStaleBranch = isSlotRefreshStaleBranch(
    branch,
    { defaultBranch, slotTrackingBranch: project?.slotTrackingBranch },
    {
      session: vars.session,
      slotId: vars.slotId,
      linkedWorktree: row.linked_worktree === true,
    },
  );
  if (isStaleBranch) {
    return {
      clean: false,
      detail: `Branch '${branch}' differs from baseline '${defaultBranch}'`,
    };
  }

  const originRef = shellQuote(`origin/${defaultBranch}..HEAD`);
  const aheadResult = await runCmd(vars, `git -C ${quotedRepo} rev-list --count ${originRef}`, {
    timeout: 15_000,
  });
  if (aheadResult.exitCode === 0) {
    const aheadCount = Number.parseInt(aheadResult.stdout.trim(), 10);
    if (Number.isFinite(aheadCount) && aheadCount > 0) {
      return {
        clean: false,
        detail: `${aheadCount} unpushed commit${aheadCount === 1 ? '' : 's'} ahead of origin/${defaultBranch} on '${branch}'`,
      };
    }
  }
  return { clean: true };
}

/**
 * Verify a slot checkout is clean on its baseline branch with no uncommitted files
 * and no unpushed commits ahead of `origin/<defaultBranch>` (ADR-076 §3.2 / §5).
 */
export async function checkWorkspaceBaselineClean(
  vars: SlotVars,
  row: Readonly<Record<string, unknown>>,
  deps: WorkspaceCleanCheckDeps = {},
): Promise<WorkingTreeCleanCheckResult> {
  const runCmd = deps.execOnSlot ?? execOnSlot;
  const readProject = deps.loadProjectConfig ?? loadProjectConfig;
  const quotedRepo = shellQuote(vars.repo);
  const result = await runCmd(vars, `git --no-optional-locks -C ${quotedRepo} status --porcelain`, {
    timeout: 15_000,
  });
  if (result.exitCode !== 0) {
    return {
      clean: false,
      detail: (result.stderr || result.stdout || `git status failed (${result.exitCode})`).trim(),
    };
  }
  const output = result.stdout.trim();
  if (output) {
    const lines = output.split(/\r?\n/).filter(Boolean);
    const preview = lines.slice(0, 5).join(', ');
    const suffix = lines.length > 5 ? ` (+${lines.length - 5} more)` : '';
    return {
      clean: false,
      detail: `${lines.length} uncommitted file${lines.length === 1 ? '' : 's'}: ${preview}${suffix}`,
    };
  }
  return checkBaselineBranchAndAhead(vars, quotedRepo, row, runCmd, readProject);
}

/** Why a reset must keep the slot held: a resource that may still run would leak into the next run. */
export function resourceStopRefusal({
  notStopped = [],
  skippedReason,
}: SlotCleanupResult): string | null {
  if (notStopped.length === 0) return null;
  const left = notStopped.map((id) => `${id}: ${skippedReason?.[id] ?? 'still running'}`);
  return `Slot resources did not stop (${left.join('; ')}); the slot stays held. Retry the reset, or park and release instead.`;
}
