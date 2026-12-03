import path from 'node:path';

import { type CopilotCheckoutIdentity, type NativeSessionTargetParams } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { loadMemory } from '../chat/chat-memory.js';
import { loadProjectConfigs, observedProjectPackRoot } from '../fleet/state.js';

import { formatCopilotHandoverForBootstrap, readCopilotHandover } from './handover.js';
import { copilotLocalGatewayUrl } from './launcher.js';
import { formatCopilotMemoryForBootstrap, readCopilotMemory } from './memory.js';
import { CopilotRuntimeStore, redactCopilotValue } from './session-store.js';
import { DEFAULT_COPILOT_SOUL, formatCopilotSoulForBootstrap, readCopilotSoul } from './soul.js';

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

export interface CopilotProjectIndexEntry {
  name: string;
  configPath?: string;
  repoIdentity?: string;
}

export interface CopilotMonitoringPaths {
  home: string;
  logsDir: string;
  extraLogDirs: string[];
  runArchiveDir: string;
  copilotRuntimeDir: string;
  soulPath?: string;
  memoryPath?: string;
  handoverPath?: string;
  projectsDir: string;
  poolDir: string;
}

export interface CopilotBootstrapInput {
  generatedAt: string;
  gatewayPort?: string | number;
  gatewayUrl?: string;
  soul?: string;
  operatorMemory?: {
    enabled: boolean;
    content: string;
  };
  /** Ephemeral active continuity captured during the most recent session rollover (HANDOVER.md). */
  handover?: string;
  runtime: {
    runner: string;
    model: string;
    safetyTier: string;
    nativeSession?: NativeSessionTargetParams;
  };
  checkout: CopilotCheckoutIdentity;
  savedMemory: string;
  projectsIndex?: readonly CopilotProjectIndexEntry[];
  monitoringPaths?: CopilotMonitoringPaths;
}

const MAX_MEMORY_CHARS = 16_000;
const MAX_SECTION_CHARS = 24_000;

function section(title: string, value: unknown, maxChars = MAX_SECTION_CHARS): string {
  const redacted = redactCopilotValue(value);
  const serialized = typeof redacted === 'string' ? redacted : JSON.stringify(redacted, null, 2);
  const body =
    serialized.length <= maxChars
      ? serialized
      : `${serialized.slice(0, maxChars)}\n... [truncated ${serialized.length - maxChars} chars; query gateway RPC or Monitoring paths for full history]`;
  return `## ${title}\n${body}`;
}

function formatProjectsIndex(projects: readonly CopilotProjectIndexEntry[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const project of projects) {
    if (!project.name || seen.has(project.name)) continue;
    seen.add(project.name);
    const repo = sanitizeRepoIdentity(project.repoIdentity);
    const parts = [
      project.name,
      ...(project.configPath ? [`config:${project.configPath}`] : []),
      ...(repo ? [`repo:${repo}`] : []),
    ];
    lines.push(parts.join(' | '));
  }
  return lines;
}

export function buildCopilotBootstrapBrief(input: CopilotBootstrapInput): string {
  const localGatewayUrl = input.gatewayUrl ?? copilotLocalGatewayUrl(input.gatewayPort);
  const checkoutPath = input.checkout.path?.trim();
  const copilotSkillPath = checkoutPath
    ? path.join(checkoutPath, '.agents/skills/fs-copilot/SKILL.md')
    : '.agents/skills/fs-copilot/SKILL.md';
  const projectsIndex = input.projectsIndex?.length ? formatProjectsIndex(input.projectsIndex) : [];
  const operatorMemoryEnabled = input.operatorMemory?.enabled === true;
  const formattedOperatorMemory = operatorMemoryEnabled
    ? formatCopilotMemoryForBootstrap(input.operatorMemory?.content ?? '')
    : '';
  const formattedHandover = input.handover ? formatCopilotHandoverForBootstrap(input.handover) : '';
  const monitoringPaths = input.monitoringPaths
    ? {
        ...input.monitoringPaths,
        soulPath:
          input.monitoringPaths.soulPath ??
          path.join(input.monitoringPaths.copilotRuntimeDir, 'SOUL.md'),
        ...(operatorMemoryEnabled
          ? {
              memoryPath:
                input.monitoringPaths.memoryPath ??
                path.join(input.monitoringPaths.copilotRuntimeDir, 'MEMORY.md'),
            }
          : { memoryPath: undefined }),
        ...(formattedHandover
          ? {
              handoverPath:
                input.monitoringPaths.handoverPath ??
                path.join(input.monitoringPaths.copilotRuntimeDir, 'HANDOVER.md'),
            }
          : { handoverPath: undefined }),
        skillPath: copilotSkillPath,
        localGatewayUrl,
        ...(projectsIndex.length ? { projectsIndex } : {}),
      }
    : {
        skillPath: copilotSkillPath,
        localGatewayUrl,
        ...(projectsIndex.length ? { projectsIndex } : {}),
      };
  const soulSection = formatCopilotSoulForBootstrap(input.soul ?? DEFAULT_COPILOT_SOUL);

  return [
    '# Gateway Co-Pilot Agent Runtime Bootstrap',
    `Generated deterministically at ${input.generatedAt}. This is context, not authorization.`,
    `## Co-Pilot Soul (SOUL.md)\n${soulSection}`,
    ...(formattedOperatorMemory
      ? [
          [
            '## Operator Memory (Curated)',
            `Curate durable operator preferences and conventions via \`farmslot --url ${localGatewayUrl} --json rpc copilot.memory.append '{"entry":"...","section":"..."}'\` or prune/rewrite with \`copilot.memory.set\` (16 KB max).`,
            'Strict admission gate:',
            '- ONLY memorize: durable operator preferences, recurring cross-session conventions, hard operational constraints, or explicit "remember this" requests.',
            '- NEVER memorize: transient run IDs, open PR numbers, one-off debugging details, secrets/tokens/credentials, or state queryable from live RPCs (that belongs in ephemeral HANDOVER.md or live queries).',
            '- Prefer updating/pruning existing bullets via `copilot.memory.set` over blind appending so MEMORY.md stays crisp and contradiction-free.',
            '',
            formattedOperatorMemory,
          ].join('\n'),
        ]
      : []),
    ...(formattedHandover
      ? [
          [
            '## Previous session handover (active continuity — verify against live RPCs)',
            'Ephemeral rollover snapshot (4 KB max, overwritten on each rollover — never treat as durable memory). Verify active runs, PRs, slots, and pending decisions against live gateway RPCs before acting.',
            '',
            formattedHandover,
          ].join('\n'),
        ]
      : []),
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
    section('Saved Co-Pilot memory', input.savedMemory || 'No saved memory.', MAX_MEMORY_CHARS),
    section('Monitoring and log paths', monitoringPaths),
    section('Direct CLI tool directory', {
      environment:
        'FARMSLOT_HOME and FARMSLOT_URL are pre-configured (and GW_URL is unset) in your session environment. Include `--url` in `farmslot` commands so routing targets this exact gateway even if an older `farmslot` binary is on PATH.',
      localGatewayUrl,
      rpcTemplate: `farmslot --url ${localGatewayUrl} --json rpc <method> '<json>'`,
      coldBootRule:
        'On initial boot, read this brief once, reply with a single brief ready line (e.g. "Co-Pilot ready."), and wait for the operator — zero proactive scans or wasted tokens.',
      playbookSkill: {
        path: copilotSkillPath,
        usage:
          'On-demand troubleshooting and workflow playbook. Read it only for deeper troubleshooting, incident triage, or unfamiliar Farmslot workflows; skip it on cold boot and simple status overviews.',
      },
      sandboxedAccess:
        'Prefer typed read-only `farmslot --url ... --json rpc ...` calls, which route over WebSocket node-link across all configured machines without SSH or dangerous mode. Note: `health.ssh` in `fleet.status` is a legacy field name indicating node-link reachability — never shell out to manual `ssh` probes.',
      commands: {
        fleetAndActiveRuns: {
          command: `farmslot --url ${localGatewayUrl} --json rpc operator.snapshot '{}'`,
          usage:
            'Primary fast-path overview of slot counts, machines, activeRuns (capped at 50), queue, pendingDecisions, and recentEvents. Check `fleet.checkedAt` and zero slot counts before treating fleet counts as current; if `counts.activeRuns == 50`, note possible truncation and use filtered `run.list`.',
        },
        singleRunInspection: {
          command: `farmslot --url ${localGatewayUrl} --json rpc run.contextBundle '{"runId":"<id>"}'`,
          usage:
            'Inspect a healthy or in-progress run (`run`, `currentSteps`, `pendingDecisions`, gateway-local `taskFiles` and `artifacts`). If a remote slot file preview is omitted, treat it as unavailable rather than absent and fall back to retained-artifact or node-link reads.',
        },
        failureRecovery: {
          command: `farmslot --url ${localGatewayUrl} --json rpc run.recoveryProposal '{"runId":"<id>"}'`,
          usage:
            'Use ONLY when diagnosing a blocked or failed run (calls `run.contextBundle` internally, so do not call both unless you need full previews beyond `proposal.evidence`). Check before raw logs.',
        },
        pendingDecisions: {
          command: `farmslot --url ${localGatewayUrl} --json rpc decision.list '{}'`,
          usage:
            'Inspect full pending operator gates and action IDs when `operator.snapshot` summary is not enough.',
        },
        prRulesAndPrs: {
          commands: [
            `farmslot --url ${localGatewayUrl} --json rpc prRules.list '{}'`,
            `farmslot --url ${localGatewayUrl} --json rpc pr.list '{}'`,
          ],
          usage: 'Inspect configured PR automation rules and tracked pull requests.',
        },
        recipeEvidence: {
          command: `farmslot --url ${localGatewayUrl} --json rpc run.recipeRunsForRun '{"runId":"<id>"}'`,
          usage: 'Inspect recipe executions and captured evidence metadata for a run.',
        },
        slotDiffs: {
          command: `farmslot --url ${localGatewayUrl} --json rpc git.branchDiff '{"slotId":"<slot>","base":"refs/remotes/origin/main"}'`,
          usage:
            'Inspect committed branch diff strictly read-only without running `git fetch` or taking index locks. Always pass a full `refs/...` base (e.g. `refs/remotes/origin/main`); use `operator.snapshot` or filtered `fleet.status` for lock-free slot state.',
        },
        nativeSessions: {
          command: `farmslot --url ${localGatewayUrl} --json rpc native.session.list '{}'`,
          usage: 'List active and recent native agent sessions across nodes.',
        },
        hostAndProviderHealth: {
          commands: [
            `farmslot --url ${localGatewayUrl} --json rpc gateway.doctor '{}'`,
            `farmslot --url ${localGatewayUrl} --json rpc node.health.all '{}'`,
            `farmslot --url ${localGatewayUrl} --json rpc copilot.status '{}'`,
          ],
          usage:
            'Check gateway readiness, per-host provider CLI health, and the last Co-Pilot provider probe.',
        },
        filteredFleetStatus: {
          command: `farmslot --url ${localGatewayUrl} --json rpc fleet.status '{}' | jq '.fleet.slots[] | select(.lifecycle != "ready" or (.dispatchable | not) or .configError != null or .repoBlocker != null) | {slot, machine, project, lifecycle, phase, dispatchable, branch, health, configError, repoBlocker}'`,
          usage: 'Query per-slot health or topology; always filter through `jq` or Python.',
        },
        backlogAndQueue: {
          commands: [
            `farmslot --url ${localGatewayUrl} --json rpc backlog.list '{"status":"queued"}'`,
            `farmslot --url ${localGatewayUrl} --json rpc dispatch.queue.list '{}'`,
          ],
          usage: 'Inspect queued backlog items and active dispatch queue entries.',
        },
        logs: {
          paths: ['logsDir', 'runArchiveDir'],
          usage:
            'Read targeted files under `logsDir` or `runArchiveDir` (from Monitoring and log paths) only if RPC evidence leaves root cause unclear.',
        },
      },
      speedGuardrails: [
        'NEVER run `find` across `~/dev/*` or crawl worktree `temp/tasks`, `.claude`, or `node_modules` for a status overview.',
        'NEVER dump unfiltered `run.list` or `fleet.status` to stdout (they exceed 300 KB).',
        'Keep overview turns to 1-2 RPC calls (<10s) and offer to drill into a specific run or slot on follow-up.',
      ],
    }),
    section('Interactive operator cards (farmslot-card)', {
      fenceTag: 'farmslot-card',
      whenToUse:
        'Emit a fenced ```farmslot-card JSON block whenever the operator benefits from a structured mobile/desktop card: `choice` for option picking, `dispatch` for run launch settings, `navigate` for semantic deep links, `media` for captured screenshot/video proof strips, `diff` for compact code-change summaries with expandable hunks, `review-gate` for run gate triage with claims/thumbnails/actions, `confirm` for explicit step-by-step confirmation before impactful actions, and `visual` for sandboxed HTML+SVG+CSS architecture diagrams, flowcharts, comparisons, debugging timelines, or `/visual` / "explain visually" requests (with click-to-annotate feedback).',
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
        visual: {
          version: 1,
          kind: 'visual',
          title: 'Dispatch pipeline overview',
          summary: 'Flow from Companion request through Gateway to slot execution.',
          height: 280,
          annotatable: true,
          html: '<div class="card"><h3 id="flow-title">Dispatch Flow</h3><svg viewBox="0 0 360 64"><rect id="node-gw" x="8" y="12" width="100" height="40" rx="8" fill="var(--fs-surface-2)" stroke="var(--fs-accent)"/><text x="58" y="36" fill="var(--fs-text)" text-anchor="middle" font-size="12">Gateway</text></svg></div>',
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
        'Visual cards render offline inside a strict CSP sandbox (zero external URLs, scripts, fonts, or network fetches). Emit self-contained HTML+SVG+CSS (<= 128 KiB UTF-8) styled with `--fs-bg`, `--fs-surface`, `--fs-surface-2`, `--fs-text`, `--fs-muted`, `--fs-border`, `--fs-accent`, `--fs-success`, `--fs-warning`, and `--fs-danger`; add semantic `id` or `data-testid` attributes to key nodes for clean click-to-annotate pins.',
      ],
    }),
  ].join('\n\n');
}

export async function buildLiveCopilotBootstrapBrief(input: {
  runtime: CopilotBootstrapInput['runtime'];
  checkout: CopilotCheckoutIdentity;
  store?: CopilotRuntimeStore;
  /** Whether to read and inject HANDOVER.md; controllers bind this to the committed rotation's successor and owner. */
  includeHandover?: boolean;
  loadSavedMemory?: () => Promise<string>;
  loadProjects?: () => Promise<readonly { name: string; repoUrl?: string }[]>;
}): Promise<string> {
  const store = input.store ?? new CopilotRuntimeStore();
  const [soul, operatorMemory, handover, savedMemory, projects] = await Promise.all([
    readCopilotSoul(store),
    readCopilotMemory(store).catch((error) => {
      console.warn(
        '[copilot] Ignoring unreadable optional MEMORY.md during bootstrap:',
        error instanceof Error ? error.message : String(error),
      );
      return { enabled: false, content: '' };
    }),
    input.includeHandover === false
      ? Promise.resolve('')
      : readCopilotHandover(store).catch((error) => {
          console.warn(
            '[copilot] Ignoring unreadable optional HANDOVER.md during bootstrap:',
            error instanceof Error ? error.message : String(error),
          );
          return '';
        }),
    (input.loadSavedMemory ?? loadMemory)().catch(() => ''),
    (input.loadProjects ?? loadProjectConfigs)().catch(() => []),
  ]);
  const farmPaths = currentFarmPaths('gateway');
  const seenProjects = new Set<string>();
  const projectsIndex: CopilotProjectIndexEntry[] = [];
  for (const project of projects) {
    if (seenProjects.has(project.name)) continue;
    seenProjects.add(project.name);
    const packRoot = observedProjectPackRoot(project.name);
    const repoIdentity = sanitizeRepoIdentity(project.repoUrl);
    projectsIndex.push({
      name: project.name,
      ...(packRoot ? { configPath: path.join(packRoot, 'project.json') } : {}),
      ...(repoIdentity ? { repoIdentity } : {}),
    });
  }
  const monitoringPaths: CopilotMonitoringPaths = {
    home: farmPaths.home,
    logsDir: farmPaths.state.logs,
    extraLogDirs: farmPaths.state.extraLogDirs,
    runArchiveDir: farmPaths.data.runArchive,
    copilotRuntimeDir: store.dir,
    soulPath: store.soulPath,
    ...(operatorMemory.enabled ? { memoryPath: store.memoryPath } : {}),
    ...(handover.trim() ? { handoverPath: store.handoverPath } : {}),
    projectsDir: farmPaths.projects,
    poolDir: farmPaths.pool,
  };
  return buildCopilotBootstrapBrief({
    generatedAt: new Date().toISOString(),
    gatewayUrl: copilotLocalGatewayUrl(),
    soul: soul.content,
    operatorMemory: {
      enabled: operatorMemory.enabled,
      content: operatorMemory.content,
    },
    handover,
    runtime: input.runtime,
    checkout: input.checkout,
    savedMemory,
    projectsIndex,
    monitoringPaths,
  });
}
