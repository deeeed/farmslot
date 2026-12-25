import type { PRMonitor } from '../contracts/pr-monitoring.js';
import { nativeSessionPrKey } from '../rpc/native-session-links.js';
import {
  reviewRoundAdmissionsInScope,
  reviewRoundBudgetForRun,
  type ReviewRoundBudgetSource,
} from '../runs/review-retries.js';

import type { LivePlanLink, LivePlanRun, LivePlanSession } from './live-plan-panel.js';

/** What the farm's PR monitor last saw, joined to Live Plan sessions and runs. */
export type LivePlanMonitor = Pick<
  PRMonitor,
  'config' | 'lifecycle' | 'observation' | 'originatingRunIds' | 'repairs'
>;

export interface LivePlanPr {
  host: string;
  repo: string;
  number: number;
  url?: string;
}

export interface LivePlanPrFacts {
  monitorFor(pr: LivePlanPr): LivePlanMonitor | undefined;
  monitorForRun(run: LivePlanRun): LivePlanMonitor | undefined;
  /** The PR a run published, from its publication record, its project's repo or its monitor. */
  prForRun(run: LivePlanRun): LivePlanPr | undefined;
  /** `owner/repo` of a project when a monitor or a session knows it, else the project id. */
  repoForProject(project: string | undefined): string | undefined;
}

export function livePlanPrFacts(
  monitors: readonly LivePlanMonitor[],
  sessions: readonly LivePlanSession[],
): LivePlanPrFacts {
  const byPr = new Map<string, LivePlanMonitor>();
  const byRun = new Map<string, LivePlanMonitor[]>();
  const repos = new Map<string, Pick<LivePlanPr, 'host' | 'repo'>>();
  for (const monitor of monitors) {
    byPr.set(nativeSessionPrKey(monitor.config.pr), monitor);
    for (const runId of monitor.originatingRunIds)
      byRun.set(runId, [...(byRun.get(runId) ?? []), monitor]);
    if (monitor.config.project) repos.set(monitor.config.project, monitor.config.pr);
  }
  for (const { project } of sessions)
    if (project?.repo) repos.set(project.id, { host: 'github.com', repo: project.repo });
  // A run may record only its PR number; its project then names the repo.
  const publishedPr = (run: LivePlanRun): LivePlanPr | undefined => {
    const { prNumber: number } = run;
    const published = run.prPublications
      ?.filter(({ pr }) => !number || pr.number === number)
      .at(-1)?.pr;
    const repo = repos.get(run.project ?? '');
    return published ?? (number && repo ? { host: repo.host, repo: repo.repo, number } : undefined);
  };
  // A run can publish more than once: the monitor of an earlier PR must not stand in for this one.
  const monitorForRun = (run: LivePlanRun) => {
    const pr = publishedPr(run);
    const number = pr?.number ?? run.prNumber;
    return (
      (pr && byPr.get(nativeSessionPrKey(pr))) ??
      byRun
        .get(run.id)
        ?.filter(({ config }) => !number || config.pr.number === number)
        .at(-1)
    );
  };
  return {
    monitorFor: (pr) => byPr.get(nativeSessionPrKey(pr)),
    monitorForRun,
    prForRun: (run) => monitorForRun(run)?.config.pr ?? publishedPr(run),
    repoForProject: (project) => (project ? (repos.get(project)?.repo ?? project) : undefined),
  };
}

export function livePlanPrLink(pr: LivePlanPr): LivePlanLink {
  return {
    label: `PR #${pr.number}`,
    target: {
      kind: 'pr',
      url: pr.url ?? `https://${pr.host}/${pr.repo}/pull/${pr.number}`,
      number: pr.number,
    },
  };
}

/** `CI 28/30, 1 failed, 1 pending`. Skipped checks are not part of the total. */
export function livePlanCiLabel(monitor: LivePlanMonitor | undefined): string | undefined {
  const checks = monitor?.observation?.checks?.filter(({ status }) => status !== 'skipped');
  if (!checks?.length) return undefined;
  const count = (...statuses: string[]) =>
    checks.filter(({ status }) => statuses.includes(status)).length;
  const failed = count('failed', 'cancelled');
  const pending = count('pending', 'unknown');
  return [
    `CI ${count('passed')}/${checks.length}`,
    failed ? `${failed} failed` : '',
    pending ? `${pending} pending` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

const REVIEW_LABELS = {
  approved: 'approved',
  'changes-requested': 'changes requested',
  'review-required': 'review required',
  unknown: undefined,
} as const;

/** CI, then the run's own review rounds, or the forge's review decision without a run. */
export function livePlanPrStatus(
  monitor: LivePlanMonitor | undefined,
  run?: LivePlanRun,
): string | undefined {
  const rounds = run && livePlanReviewRound(run);
  const observation = monitor?.observation;
  return (
    [
      livePlanCiLabel(monitor),
      rounds ?? (observation && REVIEW_LABELS[observation.reviewDecision]),
      observation?.mergeability === 'conflicting' ? 'merge conflict' : undefined,
    ]
      .filter(Boolean)
      .join(' · ') || undefined
  );
}

function livePlanReviewRound(run: LivePlanRun): string | undefined {
  if (!run.reviewRoundAdmissions?.length) return undefined;
  const source: ReviewRoundBudgetSource = { flowType: 'dev', ...run };
  const { used, limit } = reviewRoundBudgetForRun(source);
  // An admitted round without a verdict yet is the one under way.
  const pending = reviewRoundAdmissionsInScope(source).some(
    (id) => run.reviewRoundSettlements?.[id]?.kind === 'pending',
  );
  const round = pending ? used + 1 : used;
  return round ? `review round ${round}/${limit}` : undefined;
}

export const livePlanPrOpen = (monitor: LivePlanMonitor | undefined): boolean =>
  !monitor?.observation || monitor.observation.state === 'open';
