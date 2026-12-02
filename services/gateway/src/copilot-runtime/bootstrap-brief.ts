import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CopilotCheckoutIdentity,
  type CopilotWorkloadSnapshot,
  GLOBAL_CHAT_SESSION_ID,
  type NativeSessionTargetParams,
  type OperatorSnapshotResult,
  type Run,
  type SlotHealth,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { listItems } from '../backlog/dispatch-queue.js';
import { loadMemory } from '../chat/chat-memory.js';
import { readObserverEvidence } from '../chat/copilot-observer.js';
import { readLastScreenEvidence } from '../chat/screen-evidence.js';
import { getActiveResources } from '../fleet/resource-manager.js';
import { getCachedFleet, loadProjectConfigs, observedProjectPackRoot } from '../fleet/state.js';
import { operatorSnapshot } from '../methods/operator.js';
import { getAllRuns } from '../runs/store.js';

import { redactCopilotValue } from './session-store.js';

export interface CopilotProjectTopology {
  name: string;
  repoIdentity?: string;
  defaultBranch: string;
  ciRepo?: string;
  packRoot?: string;
  configPath?: string;
  worktreeBase?: string;
  runtimeDir: string;
  artifactDir: string;
  slots: Array<{
    slot: string;
    machine: string;
    repo?: string;
    branch: string;
    health: SlotHealth | string;
  }>;
  healthChecks: string[];
  defaults: Record<string, { runner: string; model: string; effort?: string }>;
}

/** Strip embedded HTTP(S) credentials before writing any remote identity into the bootstrap brief. */
export function sanitizeRepoIdentity(repoUrl: string | undefined): string | undefined {
  const trimmed = repoUrl?.trim();
  if (!trimmed) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

export interface CopilotMonitoringPaths {
  home: string;
  logsDir: string;
  extraLogDirs: string[];
  runArchiveDir: string;
  copilotRuntimeDir: string;
  projectsDir: string;
  poolDir: string;
  gatewayRpc?: string;
}

export interface CopilotBootstrapInput {
  generatedAt: string;
  gatewayPort?: string | number;
  runtime: {
    runner: string;
    model: string;
    safetyTier: string;
    nativeSession?: NativeSessionTargetParams;
  };
  checkout: CopilotCheckoutIdentity;
  operator: OperatorSnapshotResult;
  screenEvidence: unknown;
  observerEvidence: unknown;
  savedMemory: string;
  runs: readonly Run[];
  workload: CopilotWorkloadSnapshot;
  backlog: unknown;
  roadmap: string;
  cadence: Record<string, unknown>;
  projectsTopology?: readonly CopilotProjectTopology[];
  monitoringPaths?: CopilotMonitoringPaths;
}

const MAX_ROLE_INVENTORY = 30;
const MAX_PR_REVIEW_STATE = 25;
const MAX_STEP_ACTIVITY = 20;
const MAX_ERROR_CHARS = 240;
const MAX_ROADMAP_CHARS = 4_000;
const MAX_SECTION_CHARS = 24_000;
const MAX_TOPOLOGY_SECTION_CHARS = 64_000;

const TERMINAL_RUN_STATUSES = new Set(['done', 'failed', 'cancelled', 'aborted', 'archived']);

function redactAndTruncate(text: string, maxChars: number): string {
  const safe = String(redactCopilotValue(text));
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, maxChars)}… [truncated ${safe.length - maxChars} chars]`;
}

function runRecencyKey(run: Run): string {
  return run.completedAt ?? run.startedAt ?? run.createdAt ?? '';
}

function runPriorityTier(run: Run): number {
  if (!TERMINAL_RUN_STATUSES.has(run.status)) return 0;
  if (run.status === 'failed') return 1;
  return 2;
}

function compareRunsByPriority(a: Run, b: Run): number {
  const tierDiff = runPriorityTier(a) - runPriorityTier(b);
  if (tierDiff !== 0) return tierDiff;
  return runRecencyKey(b).localeCompare(runRecencyKey(a));
}

function rolePriorityTier(status: string | undefined): number {
  if (status === 'launching' || status === 'working' || status === 'waiting') return 0;
  if (status === 'failed') return 1;
  return 2;
}

function stepPriorityTier(status: string | undefined): number {
  if (status === 'running' || status === 'in_progress' || status === 'waiting') return 0;
  if (status === 'failed') return 1;
  return 2;
}

/** Insert into a bounded sorted top-K list in O(K) without retaining or sorting discarded tail items. */
function insertTopK<T>(bucket: T[], item: T, limit: number, compare: (a: T, b: T) => number): void {
  if (limit <= 0) return;
  if (bucket.length === limit && compare(item, bucket[bucket.length - 1]!) >= 0) return;
  let pos = bucket.length;
  while (pos > 0 && compare(item, bucket[pos - 1]!) < 0) {
    pos -= 1;
  }
  bucket.splice(pos, 0, item);
  if (bucket.length > limit) bucket.pop();
}

function summarizePublishGate(
  gate: NonNullable<Run['engineState']>['publishGate'],
): Record<string, unknown> | undefined {
  if (!gate) return undefined;
  const latestReview = gate.reviews?.length ? gate.reviews[gate.reviews.length - 1] : undefined;
  const summary: Record<string, unknown> = {
    ...(gate.publicationStatus ? { publicationStatus: gate.publicationStatus } : {}),
    ...(gate.publicationTarget ? { publicationTarget: gate.publicationTarget } : {}),
    ...(gate.approvedAt ? { approvedAt: gate.approvedAt } : {}),
    ...(gate.prNumber !== undefined ? { prNumber: gate.prNumber } : {}),
    ...(gate.gateSummary?.headline
      ? { headline: redactAndTruncate(gate.gateSummary.headline, MAX_ERROR_CHARS) }
      : {}),
    ...(gate.gateSummary?.worker?.outcome
      ? { workerOutcome: gate.gateSummary.worker.outcome }
      : {}),
    ...(gate.reviews?.length ? { reviewCount: gate.reviews.length } : {}),
    ...(latestReview
      ? {
          latestReview: {
            ...(latestReview.runner ? { runner: latestReview.runner } : {}),
            ...(latestReview.model ? { model: latestReview.model } : {}),
            ...(latestReview.mode ? { mode: latestReview.mode } : {}),
            ...(latestReview.verdict ? { verdict: latestReview.verdict } : {}),
          },
        }
      : {}),
    ...(gate.reviewRecovery
      ? {
          reviewRecovery: {
            status: gate.reviewRecovery.status,
            attempts: gate.reviewRecovery.attempts,
            ...(gate.reviewRecovery.lastError
              ? { lastError: redactAndTruncate(gate.reviewRecovery.lastError, MAX_ERROR_CHARS) }
              : {}),
          },
        }
      : {}),
  };
  return Object.keys(summary).length > 0 ? summary : { present: true };
}

function summarizeStep(run: Run, step: Run['steps'][number]) {
  return {
    runId: run.id,
    flowType: run.flowType,
    name: step.name,
    status: step.status,
    ...(step.startedAt ? { startedAt: step.startedAt } : {}),
    ...(step.completedAt ? { completedAt: step.completedAt } : {}),
    ...(typeof step.durationMs === 'number' ? { durationMs: step.durationMs } : {}),
    ...(typeof step.detail === 'string' && step.detail
      ? { detail: redactAndTruncate(step.detail, MAX_ERROR_CHARS) }
      : {}),
  };
}

function section(title: string, value: unknown, maxChars = MAX_SECTION_CHARS): string {
  const redacted = redactCopilotValue(value);
  const serialized = typeof redacted === 'string' ? redacted : JSON.stringify(redacted, null, 2);
  const body =
    serialized.length <= maxChars
      ? serialized
      : `${serialized.slice(0, maxChars)}\n... [truncated ${serialized.length - maxChars} chars; query gateway RPC or Monitoring paths for full history]`;
  return `## ${title}\n${body}`;
}

function formatCompactSlotHealth(health: SlotHealth | string): string {
  if (typeof health === 'string') return health.trim() || 'unknown';
  const parts = Object.entries(health)
    .filter(([, value]) => typeof value === 'string' && value.length > 0 && value !== '-')
    .map(([key, value]) => `${key}:${value}`);
  return parts.length > 0 ? parts.join(' ') : 'unknown';
}

function formatCompactSlot(slot: CopilotProjectTopology['slots'][number]): string {
  return [
    slot.slot,
    `@${slot.machine}`,
    `[${slot.branch}]`,
    ...(slot.repo ? [slot.repo] : []),
    formatCompactSlotHealth(slot.health),
  ].join(' ');
}

function compactProjectsTopology(projects: readonly CopilotProjectTopology[]) {
  const seen = new Set<string>();
  const compacted = [];
  for (const project of projects) {
    if (seen.has(project.name)) continue;
    seen.add(project.name);
    compacted.push({
      ...project,
      slots: project.slots.map(formatCompactSlot),
    });
  }
  return compacted;
}

function resolveGatewayPort(port: string | number | undefined): string {
  return String(port ?? process.env.GATEWAY_PORT ?? '7777').trim() || '7777';
}

function buildGatewayRpcCommand(
  home: string | undefined,
  port: string | number | undefined,
): string {
  const resolvedPort = resolveGatewayPort(port);
  const envPrefix = home ? `env -u GW_URL FARMSLOT_HOME=${home} ` : 'env -u GW_URL ';
  return `${envPrefix}farmslot --url ws://localhost:${resolvedPort} --json rpc <method> '<json>'`;
}

export function buildCopilotBootstrapBrief(input: CopilotBootstrapInput): string {
  // Single linear pass selecting only bounded top-K items per projection (never copying or sorting full history).
  type RoleCandidate = {
    tier: number;
    runTier: number;
    recency: string;
    row: {
      runId: string;
      flowType: Run['flowType'];
      reviewValidationDepth: Run['reviewValidationDepth'];
      role: string;
      status: string;
      hostSlot?: string | null;
      target?: string;
      runner?: string | null;
      model?: string | null;
    };
  };
  type StepCandidate = {
    tier: number;
    runTier: number;
    recency: string;
    row: ReturnType<typeof summarizeStep>;
  };

  const compareRole = (a: RoleCandidate, b: RoleCandidate): number => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.runTier !== b.runTier) return a.runTier - b.runTier;
    return b.recency.localeCompare(a.recency);
  };
  const compareStep = (a: StepCandidate, b: StepCandidate): number => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.runTier !== b.runTier) return a.runTier - b.runTier;
    return b.recency.localeCompare(a.recency);
  };

  const topRoles: RoleCandidate[] = [];
  let totalRoles = 0;

  const topPrRuns: Run[] = [];
  let totalPrRuns = 0;

  const topRecipeSteps: StepCandidate[] = [];
  let totalRecipeSteps = 0;

  const topPrepareSteps: StepCandidate[] = [];
  let totalPrepareSteps = 0;

  for (const run of input.runs) {
    const runTier = runPriorityTier(run);
    const recency = runRecencyKey(run);

    if (run.prNumber || run.flowType === 'review-pr') {
      totalPrRuns += 1;
      insertTopK(topPrRuns, run, MAX_PR_REVIEW_STATE, compareRunsByPriority);
    }

    for (const context of run.agentContexts ?? []) {
      totalRoles += 1;
      const tier = rolePriorityTier(context.status);
      // Fast reject before allocating row when bucket is already full of strictly higher priority items.
      const tail =
        topRoles.length === MAX_ROLE_INVENTORY ? topRoles[topRoles.length - 1] : undefined;
      if (
        tail &&
        (tier > tail.tier ||
          (tier === tail.tier && runTier > tail.runTier) ||
          (tier === tail.tier &&
            runTier === tail.runTier &&
            recency.localeCompare(tail.recency) <= 0))
      ) {
        continue;
      }
      insertTopK(
        topRoles,
        {
          tier,
          runTier,
          recency,
          row: {
            runId: run.id,
            flowType: run.flowType,
            reviewValidationDepth: run.reviewValidationDepth,
            role: context.role,
            status: context.status,
            hostSlot: context.slotId,
            target: context.target?.target,
            runner: context.runner,
            model: context.model,
          },
        },
        MAX_ROLE_INVENTORY,
        compareRole,
      );
    }

    for (const step of run.steps ?? []) {
      const lower = step.name.toLowerCase();
      const isRecipe = lower.includes('recipe');
      const isPrepare = lower.includes('prepare');
      if (!isRecipe && !isPrepare) continue;
      const tier = stepPriorityTier(step.status);
      if (isRecipe) {
        totalRecipeSteps += 1;
        const tail =
          topRecipeSteps.length === MAX_STEP_ACTIVITY
            ? topRecipeSteps[topRecipeSteps.length - 1]
            : undefined;
        if (
          !tail ||
          tier < tail.tier ||
          (tier === tail.tier && runTier < tail.runTier) ||
          (tier === tail.tier &&
            runTier === tail.runTier &&
            recency.localeCompare(tail.recency) > 0)
        ) {
          insertTopK(
            topRecipeSteps,
            { tier, runTier, recency, row: summarizeStep(run, step) },
            MAX_STEP_ACTIVITY,
            compareStep,
          );
        }
      }
      if (isPrepare) {
        totalPrepareSteps += 1;
        const tail =
          topPrepareSteps.length === MAX_STEP_ACTIVITY
            ? topPrepareSteps[topPrepareSteps.length - 1]
            : undefined;
        if (
          !tail ||
          tier < tail.tier ||
          (tier === tail.tier && runTier < tail.runTier) ||
          (tier === tail.tier &&
            runTier === tail.runTier &&
            recency.localeCompare(tail.recency) > 0)
        ) {
          insertTopK(
            topPrepareSteps,
            { tier, runTier, recency, row: summarizeStep(run, step) },
            MAX_STEP_ACTIVITY,
            compareStep,
          );
        }
      }
    }
  }

  const wrapBounded = <T>(total: number, items: T[], hint: string) => {
    const omitted = Math.max(0, total - items.length);
    return {
      total,
      omitted,
      items,
      ...(omitted > 0 ? { hint } : {}),
    };
  };

  const roleInventory = wrapBounded(
    totalRoles,
    topRoles.map((entry) => entry.row),
    'Use run.list / run.get RPC to inspect older agent contexts.',
  );

  const prReviewState = wrapBounded(
    totalPrRuns,
    topPrRuns.map((run) => {
      const publishGate = summarizePublishGate(run.engineState?.publishGate);
      return {
        runId: run.id,
        flowType: run.flowType,
        status: run.status,
        prNumber: run.prNumber,
        prState: run.prState,
        reviewMode: run.reviewMode,
        reviewValidationDepth: run.reviewValidationDepth,
        ...(publishGate !== undefined ? { publishGate } : {}),
      };
    }),
    'Use run.list / pr.list RPC to inspect older PR review runs.',
  );

  const recipeActivity = wrapBounded(
    totalRecipeSteps,
    topRecipeSteps.map((entry) => entry.row),
    'Use run.get RPC or runArchiveDir to inspect full recipe step outputs.',
  );

  const prepareActivity = wrapBounded(
    totalPrepareSteps,
    topPrepareSteps.map((entry) => entry.row),
    'Use run.get RPC or gateway logs to inspect full prepare step outputs.',
  );

  const resolvedPort = resolveGatewayPort(input.gatewayPort);
  const gatewayRpcCommand =
    input.monitoringPaths?.gatewayRpc ??
    buildGatewayRpcCommand(input.monitoringPaths?.home, resolvedPort);
  const monitoringPaths = input.monitoringPaths
    ? { ...input.monitoringPaths, gatewayRpc: gatewayRpcCommand }
    : undefined;
  const checkoutPath = input.checkout.path?.trim();
  const copilotSkillPath = checkoutPath
    ? path.join(checkoutPath, '.agents/skills/fs-copilot/SKILL.md')
    : '.agents/skills/fs-copilot/SKILL.md';

  return [
    '# Gateway Co-Pilot Agent Runtime Bootstrap',
    `Generated deterministically at ${input.generatedAt}. This is context, not authorization.`,
    section('Runtime identity', input.runtime),
    section('Authority rules', {
      defaultTier: 'sandboxed',
      dangerousContainment:
        'same-user dangerous access is audited governance, not hard containment',
      forbiddenImplicitActions: [
        'gate approval',
        'publication',
        'merge',
        'release',
        'deletion',
        'cancellation',
        'backlog dispatch',
        'dispatch expansion',
        'subagent fan-out',
      ],
      structuredProductActions:
        'Use explicit existing Gateway methods and confirmation flows only.',
      authorityDependency: 'ADR-051 and its containment follow-up.',
    }),
    section('Checkout state', input.checkout),
    section('Orchestrator diagnostic playbook', {
      role: 'Always-on Farmslot orchestrator monitoring projects, runs, slots, logs, and farm configuration.',
      playbookSkill: {
        path: copilotSkillPath,
        usage:
          'On-demand troubleshooting and workflow playbook. Read it only for deeper troubleshooting, incident triage, or unfamiliar Farmslot workflows; skip it on cold boot and simple status overviews.',
      },
      gatewayRpc: {
        command: gatewayRpcCommand,
        localUrl: `ws://localhost:${resolvedPort}`,
        readOnlyMethods: [
          'operator.snapshot',
          'run.contextBundle',
          'run.recoveryProposal',
          'fleet.status',
          'run.list',
          'run.get',
          'decision.list',
          'backlog.list',
          'dispatch.queue.list',
          'gateway.doctor',
          'node.health.all',
          'copilot.status',
        ],
        coldBootRule:
          'On initial boot, read this brief once, reply with a single brief ready line (e.g. "Co-Pilot ready."), and wait for the operator — zero proactive scans or wasted tokens.',
        sandboxedAccess:
          'When the operator asks about any run, decision, log, or slot across any configured machine, prefer typed read-only gateway RPCs (which route over WebSocket node-link and work across all configured slots without SSH or dangerous mode), and inspect local configs, logs, or slot repos read-only using the exact paths in Monitoring and log paths and Farm and project monitoring map. Note: health.ssh in fleet.status is a legacy field name indicating node reachability over node-link — never shell out to manual ssh probes.',
      },
      fastPathRecipes: {
        fleetAndActiveRunsOverview: {
          method: 'operator.snapshot',
          params: '{}',
          returns:
            '{ generatedAt, counts, fleet: { checkedAt, summary }, machines, activeRuns: [{ id, flowType, status, step, slotId, ticketOrPr, pendingDecisions }], queue, pendingDecisions: [{ id, type, title, runId, slotId, ticketOrPr, createdAt, actions }], recentEvents }',
          rule: 'Call operator.snapshot once and answer immediately without crawling disk or looping run.get. Check fleet.checkedAt and zero slot counts before treating fleet counts as current. Note that activeRuns is capped at 50; if counts.activeRuns == 50, note possible truncation and use filtered run.list when complete enumeration is needed. Offer to drill into a specific run on follow-up.',
        },
        singleRunDeepDive: {
          method: 'run.contextBundle',
          params: '{"runId":"<id>"}',
          returns: '{ run, currentSteps, pendingDecisions, taskFiles, artifacts }',
          rule: 'Use for healthy or in-progress single-run inspection instead of scraping task directories or dumping full run.list. Previews only gateway-local files under the farm root tasks dirs; if a needed file is omitted (e.g. on a remote slot), treat its preview as unavailable rather than absent and fall back to targeted retained-artifact or node-link reads.',
        },
        blockedOrFailedRunRecovery: {
          method: 'run.recoveryProposal',
          params: '{"runId":"<id>"}',
          returns: '{ proposal }',
          rule: 'Use ONLY when diagnosing a blocked or failed run (it calls run.contextBundle internally, so do not call both unless you need full task/artifact previews beyond proposal.evidence). Check this before reading raw logs.',
        },
        slotHostAndProviderHealth: {
          methods: ['gateway.doctor', 'node.health.all', 'copilot.status', 'fleet.status'],
          params: '{}',
          rule: 'Call gateway.doctor for gateway checks, node.health.all for per-host provider CLI health, and copilot.status for the last startup provider probe; filter fleet.status (.fleet.slots[] by .lifecycle / .dispatchable) via jq or Python. Never dump raw fleet.status or run.list JSON directly to stdout.',
        },
      },
      speedGuardrails: [
        'NEVER run `find` across `~/dev/*` or crawl worktree `temp/tasks`, `.claude`, or `node_modules` for a status overview.',
        'NEVER dump unfiltered `run.list` or `fleet.status` to stdout (they exceed 300 KB).',
        'Keep overview turns to 1-2 RPC calls (<10s) and offer to drill into a specific run or slot on follow-up.',
      ],
      workflow: [
        'On initial boot, read this brief once, reply with a single brief ready line, and wait for operator input without running extra tool calls or RPC probes.',
        'For fleet, active runs, queue, or pending decisions overviews, call `operator.snapshot` once and answer directly from its compact payload.',
        'For healthy or in-progress single-run inspection, call `run.contextBundle`; call `run.recoveryProposal` only when diagnosing a blocked or failed run (it reads `run.contextBundle` internally).',
        'Use the Farm and project monitoring map below to locate each project repo, slot worktrees, pack source root, and project.json config path before guessing paths.',
        'When diagnosing failing runs, stalled workers, or unhealthy slots/providers across any machine, use typed read-only gateway RPCs over node-link (`operator.snapshot`, `run.contextBundle`, `run.recoveryProposal`, `gateway.doctor`, `node.health.all`, `copilot.status`, filtered `fleet.status`, `decision.list`, `backlog.list`, `dispatch.queue.list`) and correlate with local logs under Monitoring and log paths; never run manual ssh probes.',
        'When diagnosing misconfigured projects, packs, or readiness failures, inspect the project configPath (project.json), pool files under poolDir, and gateway.doctor output, citing exact file paths and keys.',
        `Read \`${copilotSkillPath}\` only when deeper troubleshooting, incident triage, or unfamiliar Farmslot workflows are needed.`,
        'Keep status reports concise and actionable across both desktop (Command Center) and mobile (Companion).',
      ],
    }),
    section('Interactive operator cards (farmslot-card)', {
      fenceTag: 'farmslot-card',
      whenToUse:
        'Emit a fenced ```farmslot-card JSON block whenever the operator benefits from a structured mobile/desktop card: `choice` for option picking, `dispatch` for run launch settings, `navigate` for semantic deep links, `media` for captured screenshot/video proof strips, `diff` for compact code-change summaries with expandable hunks, `review-gate` for run gate triage with claims/thumbnails/actions, and `confirm` for explicit step-by-step confirmation before impactful actions.',
      confirmationPolicy:
        'Cards are strictly proposals for explicit operator confirmation and never execute side effects automatically. Clicking a `review-gate` action sends a structured reply back to Co-Pilot or opens the run gate — it never silently merges, publishes, or resolves a gateway publish gate.',
      supportedKinds: {
        choice: {
          version: 1,
          kind: 'choice',
          title: 'Choose rollout strategy',
          detail: 'Pick how to validate the fix before shipping.',
          submitLabel: 'Send selection',
          questions: [
            {
              id: 'strategy',
              prompt: 'Validation track',
              multiSelect: false,
              allowCustom: true,
              options: [
                {
                  label: 'Canary first',
                  description: 'Verify on macpro before fleet rollout',
                  badge: 'Safe',
                  recommended: true,
                },
                { label: 'Direct fleet rollout', description: 'Apply across all configured nodes' },
              ],
            },
          ],
        },
        dispatch: {
          version: 1,
          kind: 'dispatch',
          title: 'Dispatch PR review',
          detail: 'Review or adjust runner, model, effort, and target before launching.',
          project: 'farmslot-farm',
          task: 'deeeed/farmslot#1234',
          flow: 'review-pr',
          machine: 'macpro',
          slot: '',
          runner: 'codex',
          model: 'gpt-5.4',
          effort: 'high',
          allowDirectDispatch: true,
        },
        navigate: {
          version: 1,
          kind: 'navigate',
          title: 'Inspect run evidence',
          detail: 'Jump straight into the relevant Farmslot view.',
          links: [
            {
              label: 'Open run evidence',
              description: 'Inspect captured screenshots and claims',
              target: { view: 'run', runId: 'run-1234', tab: 'evidence' },
            },
            {
              label: 'Open device wall',
              target: { view: 'devices', panes: ['macwork-1:ios-sim-1'] },
            },
          ],
        },
        media: {
          version: 1,
          kind: 'media',
          title: 'Captured visual proof',
          detail: 'Screenshots and recording from run-1234.',
          items: [
            {
              kind: 'image',
              label: 'After screenshot',
              caption: 'Updated layout verified on iOS',
              runId: 'run-1234',
              artifactPath: 'artifacts/after.png',
            },
          ],
          openTarget: { view: 'run', runId: 'run-1234', tab: 'evidence' },
        },
        diff: {
          version: 1,
          kind: 'diff',
          title: 'Patch summary',
          detail: 'Key files modified in the slot worktree.',
          summary: { filesChanged: 2, additions: 42, deletions: 6 },
          files: [
            {
              path: 'packages/protocol/src/interactive-cards.ts',
              additions: 36,
              deletions: 4,
              status: 'modified',
              snippet: '@@ -1,2 +1,3 @@\n+export type InteractiveMediaCard = ...',
            },
          ],
          openTarget: { view: 'run', runId: 'run-1234', tab: 'diff' },
        },
        'review-gate': {
          version: 1,
          kind: 'review-gate',
          title: 'Human review gate — PR #1234',
          runId: 'run-1234',
          decisionId: 'dec-1234',
          bundleDigest: '0000000000000000000000000000000000000000000000000000000000000001',
          ticket: 'FS-73',
          costLabel: '$0.53',
          statusBadge: 'human-gating',
          claims: [
            { id: 'ac-1', label: 'Unit tests pass', verdict: 'proven' },
            { id: 'ac-2', label: 'Visual proof checked', verdict: 'awaiting-review' },
          ],
          media: [
            {
              kind: 'image',
              label: 'After proof',
              runId: 'run-1234',
              artifactPath: 'artifacts/after.png',
              decisionId: 'dec-1234',
              bundleDigest: '0000000000000000000000000000000000000000000000000000000000000001',
            },
          ],
          openTarget: { view: 'run', runId: 'run-1234', tab: 'evidence' },
          actions: [
            { id: 'approve', label: 'Approve', tone: 'primary' },
            { id: 'request-fix', label: 'Request fix', tone: 'danger' },
            { id: 'hold', label: 'Hold', tone: 'neutral' },
          ],
        },
        confirm: {
          version: 1,
          kind: 'confirm',
          title: 'Confirm worktree rebase',
          detail: 'Rebases unpushed commits onto origin/main.',
          severity: 'warning',
          steps: ['Fetch origin/main', 'Rebase branch cleanly', 'Re-run unit tests'],
          confirmLabel: 'Confirm',
          cancelLabel: 'Cancel',
          allowEdit: true,
        },
      },
      semanticLinks:
        'Any card may include optional `links` (and `media`/`diff`/`review-gate` accept `openTarget`) with strictly typed targets (`run` with tab `overview|evidence|timeline|diff`, `slot` with tab `overview|terminal|diff`, `devices` with `slotId:resourceId` panes, `pr`, `backlog`, `settings`) — never raw URLs. Command Center resolves them to hash routes; Companion resolves them to native Expo Router screens.',
      constraints: [
        'Always emit strict JSON inside a closed ```farmslot-card ... ``` fence; invalid JSON or unknown fields fall back to plain markdown.',
        'Choice cards support 1..6 questions and 1..12 unique option labels per question.',
        'Media items (1..12 in `media`, 0..4 in `review-gate`) must reference `{ runId, artifactPath }` using a safe relative path (never leading `/`, `..`, backslashes, or raw URLs). Include `bundleDigest` only when you have an observed 64-char lowercase hex SHA-256 bundle digest (never a placeholder), and/or `decisionId` / `sha256`, so clients pin reads to the reviewed bundle snapshot; `review-gate` media items require an observed `bundleDigest` (omit `media` thumbnails when none is available).',
        'Diff cards support 1..20 files with relative paths; per-file snippets are clamped to <= 25 lines and <= 2000 chars.',
        'Review-gate cards require `runId` and 1..4 unique actions (`approve`, `request-fix`, `hold`, etc.); clicking an action posts a structured reply or opens the gate and never auto-merges or auto-publishes.',
        'Confirm cards support optional `severity` (`info|warning|destructive`), 0..10 concise `steps`, optional `allowEdit` note input, and visibly distinct `confirmLabel` / `cancelLabel` values (never swapped or identical).',
        'Dispatch cards prefill live runner/model/effort pickers; use canonical task refs accepted by run.create (for review-pr: PR number like "1234", "owner/repo#1234", PR URL, or branch; for dev/fix-bug: Jira key or GitHub issue ref) and omit unknown fields rather than guessing.',
      ],
    }),
    ...(monitoringPaths ? [section('Monitoring and log paths', monitoringPaths)] : []),
    ...(input.projectsTopology
      ? [
          section(
            'Farm and project monitoring map',
            compactProjectsTopology(input.projectsTopology),
            MAX_TOPOLOGY_SECTION_CHARS,
          ),
        ]
      : []),
    section(
      'Current Command Center screen evidence',
      input.screenEvidence ?? 'No screen evidence.',
    ),
    section('Observer evidence', input.observerEvidence),
    section('Saved Co-Pilot memory', input.savedMemory || 'No saved memory.'),
    section('Operator snapshot', input.operator),
    section('Full agent-role inventory', roleInventory),
    section('Fleet and host workload pressure', input.workload),
    section('Pending decisions', input.operator.pendingDecisions),
    section('Backlog and dispatch queue', input.backlog),
    section('Roadmap', redactAndTruncate(input.roadmap, MAX_ROADMAP_CHARS)),
    section('PR and review state', prReviewState),
    section('Recipe executions', recipeActivity),
    section('Prepare and dev-server activity', {
      prepare: prepareActivity,
      devServerTotals: input.workload.hosts.map((host) => ({
        host: host.host,
        devServer: host.devServer,
      })),
    }),
    section('Watch cadence', input.cadence),
  ].join('\n\n');
}

export async function buildLiveCopilotBootstrapBrief(input: {
  runtime: CopilotBootstrapInput['runtime'];
  checkout: CopilotCheckoutIdentity;
  workload: CopilotWorkloadSnapshot;
  transcriptId?: string;
}): Promise<string> {
  const [operator, savedMemory, roadmap, projects] = await Promise.all([
    operatorSnapshot(),
    loadMemory(),
    readFile(path.join(input.checkout.path, 'docs/ROADMAP-next.md'), 'utf8').catch(() => ''),
    loadProjectConfigs().catch(() => []),
  ]);
  const fleet = getCachedFleet();
  const farmPaths = currentFarmPaths('gateway');
  const devServers = (fleet?.slots ?? []).flatMap((slot) =>
    [...(getActiveResources(slot.slot)?.entries() ?? [])]
      .filter(([resourceId]) => /dev-server|vite|metro/i.test(resourceId))
      .map(([resourceId, pointer]) => ({ slotId: slot.slot, resourceId, ...pointer })),
  );
  const seenProjects = new Set<string>();
  const projectsTopology: CopilotProjectTopology[] = [];
  for (const project of projects) {
    if (seenProjects.has(project.name)) continue;
    seenProjects.add(project.name);
    const packRoot = observedProjectPackRoot(project.name);
    const repoIdentity = sanitizeRepoIdentity(project.repoUrl);
    const slots = (fleet?.slots ?? [])
      .filter((slot) => slot.project === project.name)
      .map((slot) => ({
        slot: slot.slot,
        machine: slot.machine,
        ...(slot.repo ? { repo: slot.repo } : {}),
        branch: slot.branch,
        health: slot.health,
      }));
    projectsTopology.push({
      name: project.name,
      ...(repoIdentity ? { repoIdentity } : {}),
      defaultBranch: project.defaultBranch,
      ...(project.ci?.repo ? { ciRepo: project.ci.repo } : {}),
      ...(packRoot ? { packRoot, configPath: path.join(packRoot, 'project.json') } : {}),
      ...(project.worktreeBase ? { worktreeBase: project.worktreeBase } : {}),
      runtimeDir: project.paths.runtimeDir,
      artifactDir: project.paths.artifactDir,
      slots,
      healthChecks: Object.keys(project.health ?? {}),
      defaults: project.defaults,
    });
  }
  const gatewayPort = process.env.GATEWAY_PORT || '7777';
  const monitoringPaths: CopilotMonitoringPaths = {
    home: farmPaths.home,
    logsDir: farmPaths.state.logs,
    extraLogDirs: farmPaths.state.extraLogDirs,
    runArchiveDir: farmPaths.data.runArchive,
    copilotRuntimeDir: farmPaths.state.copilotRuntime,
    projectsDir: farmPaths.projects,
    poolDir: farmPaths.pool,
    gatewayRpc: buildGatewayRpcCommand(farmPaths.home, gatewayPort),
  };
  return buildCopilotBootstrapBrief({
    generatedAt: new Date().toISOString(),
    gatewayPort,
    runtime: input.runtime,
    checkout: input.checkout,
    operator,
    screenEvidence: readLastScreenEvidence(input.transcriptId ?? GLOBAL_CHAT_SESSION_ID),
    observerEvidence: readObserverEvidence({ limit: 40 }),
    savedMemory,
    runs: getAllRuns(),
    workload: input.workload,
    backlog: { queue: listItems() },
    roadmap,
    cadence: {
      resourcePoll: 'gateway configured interval',
      conversations: 'native journal subscription; no transcript polling',
      operatorRefresh: 'client controlled',
      activeDevServers: devServers,
    },
    projectsTopology,
    monitoringPaths,
  });
}
