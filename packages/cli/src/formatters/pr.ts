import {
  formatRepairWorktreeTtl,
  type PRMonitor,
  projectFleetPRRepairWorktrees,
  type PRStatus,
  type PRWatchPruneWorkspaceResult,
} from '@farmslot/protocol';
import { formatBytes } from '@farmslot/protocol/format';

import { boldRed, green, red, yellow } from '../colors.js';

export function formatPRStatus(pr: PRStatus): string {
  return formatPREntry(pr);
}

export function formatPRList(prs: PRStatus[]): string {
  if (!prs.length) return 'No active PRs found.\n';

  const sorted = [...prs].sort((a, b) => a.pr - b.pr);
  return sorted.map(formatPREntry).join('') + '\n';
}

function formatPREntry(r: PRStatus): string {
  const lines: string[] = [];
  const slot = r.slot || '-';
  const cs = r.checkSummary;

  // Check summary parts
  const parts: string[] = [];
  if (cs.passed) parts.push(green(`${cs.passed} pass`));
  if (cs.failed) parts.push(red(`${cs.failed} fail`));
  if (cs.pending) parts.push(yellow(`${cs.pending} pending`));
  const status = parts.join(', ') || 'no checks';

  // Overall status
  let overall: string;
  if (r.allPassed) {
    overall = green('ALL PASS');
  } else if (r.anyFailed) {
    overall = red('FAILED');
  } else {
    overall = yellow('PENDING');
  }

  lines.push(`PR #${r.pr}  [${slot}]  ${overall}  (${status})`);

  if (r.mergeConflict) {
    lines.push(`  ${boldRed('MERGE CONFLICT')}`);
  }

  if (r.failedNames.length) {
    lines.push(`  Failed: ${r.failedNames.join(', ')}`);
  }

  if (r.actionableBotComments.length) {
    lines.push(`  Bot comments (${r.actionableBotComments.length} actionable):`);
    for (const bc of r.actionableBotComments) {
      const preview =
        bc.bodyPreview.length > 80 ? bc.bodyPreview.slice(0, 80) + '...' : bc.bodyPreview;
      lines.push(`    - [${bc.label}] ${bc.author}: ${preview}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

function lifecycleLabel(lifecycle: PRMonitor['lifecycle']): string {
  if (lifecycle === 'active') return green(lifecycle);
  return lifecycle === 'paused' ? yellow(lifecycle) : lifecycle;
}

function repairWorktreeLine(monitor: PRMonitor, now: number): string | undefined {
  const entry = projectFleetPRRepairWorktrees([monitor]).values().next().value?.entries[0];
  if (!entry) return undefined;
  const prune = entry.canPrune ? 'prunable' : `prune blocked: ${entry.pruneBlockedReason}`;
  return `repair worktree ${entry.workspaceId} on ${entry.machine}: Tier ${entry.tierShortLabel}, ${formatBytes(entry.diskBytes)}, ${formatRepairWorktreeTtl(entry, now)}, ${prune}`;
}

export function formatPRWatchList(
  monitors: readonly PRMonitor[],
  schedulerError?: string,
  now: number = Date.now(),
): string {
  const lines: string[] = [];
  if (schedulerError) lines.push(red(`Scheduler error: ${schedulerError}`));
  if (!monitors.length) return [...lines, 'No PR monitors.', ''].join('\n');
  const sorted = [...monitors].sort(
    (a, b) =>
      a.config.pr.repo.localeCompare(b.config.pr.repo) || a.config.pr.number - b.config.pr.number,
  );
  for (const monitor of sorted) {
    const { repo, number } = monitor.config.pr;
    const open = monitor.incidents.filter((incident) => !incident.resolvedAt).length;
    const title = monitor.observation?.title ? `  ${monitor.observation.title}` : '';
    lines.push(
      `${monitor.id}  ${repo}#${number}  ${lifecycleLabel(monitor.lifecycle)}  ${monitor.config.policy.mode}  incidents:${open ? red(String(open)) : '0'}${title}`,
    );
    const ws = repairWorktreeLine(monitor, now);
    if (ws) lines.push(`  ${ws}`);
  }
  return [...lines, ''].join('\n');
}

export function formatPRWatchMonitor(monitor: PRMonitor, now: number = Date.now()): string {
  const { host, repo, number } = monitor.config.pr;
  const lines = [
    `${repo}#${number}  ${lifecycleLabel(monitor.lifecycle)}  (monitor ${monitor.id}, revision ${monitor.revision})`,
    `  url: https://${host}/${repo}/pull/${number}`,
    `  policy: ${monitor.config.policy.mode}${monitor.config.project ? `  project: ${monitor.config.project}` : ''}`,
  ];
  const obs = monitor.observation;
  if (obs)
    lines.push(
      `  observed ${obs.checkedAt}: ${obs.state}${obs.draft ? ' draft' : ''}, ${obs.mergeability}, review ${obs.reviewDecision}, head ${obs.headSha.slice(0, 12)}`,
    );
  if (monitor.observationError)
    lines.push(`  ${red(`observation error: ${monitor.observationError}`)}`);
  if (monitor.nextCheckAt) lines.push(`  next check: ${monitor.nextCheckAt}`);
  const open = monitor.incidents.filter((incident) => !incident.resolvedAt);
  lines.push(`  open incidents: ${open.length}`);
  for (const incident of open)
    lines.push(`    - ${incident.id} ${incident.signal.kind}: ${incident.signal.summary}`);
  for (const run of monitor.activeRuns ?? []) lines.push(`  active run: ${run.id} ${run.status}`);
  const ws = repairWorktreeLine(monitor, now);
  lines.push(`  ${ws ?? 'repair worktree: none'}`);
  return [...lines, ''].join('\n');
}

export function formatPRWatchPrune(result: PRWatchPruneWorkspaceResult): string {
  const { repo, number } = result.monitor.config.pr;
  return result.pruned
    ? `Pruned repair worktree for ${repo}#${number} (reclaimed ${formatBytes(result.reclaimedBytes)}).\n`
    : `No repair worktree to prune for ${repo}#${number}.\n`;
}
