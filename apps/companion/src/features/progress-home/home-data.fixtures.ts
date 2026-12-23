// Rows of each kind Home shows, whole and valid, for its tests.
import type {
  NativeSessionInfo,
  PendingDecision,
  RoadmapItem,
  RunListRow,
  SlotStatus,
} from '@farmslot/protocol';

/** The signed-in operator, who owns every chat here. */
export const OWNER_ID = 'owner-a';
export const AT = '2026-12-20T10:00:00.000Z';

export const chat = (id: string, extra: Partial<NativeSessionInfo> = {}): NativeSessionInfo => ({
  id,
  name: id,
  generation: 'gen-1',
  hostPid: 100,
  runner: 'scripted',
  nativeSessionId: `native-${id}`,
  ownerPrincipalId: OWNER_ID,
  executionNodeId: 'alpha',
  accountContextId: 'native-local:owner-a',
  cwd: '/workspace/app',
  executable: 'scripted',
  version: '1.0.0',
  mode: 'default',
  accountMode: 'native',
  state: 'idle',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
  ...extra,
});

export const idea = (id: string, extra: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id,
  kind: 'roadmap-item',
  project: 'wallet',
  title: `Idea ${id}`,
  stage: 'rough',
  source: { kind: 'manual' },
  body: `Idea ${id}\n`,
  createdAt: AT,
  updatedAt: AT,
  filePath: `ideas/${id}.md`,
  fileHash: `hash-${id}`,
  ...extra,
});

export const decision = (id: string, extra: Partial<PendingDecision> = {}): PendingDecision => ({
  id,
  type: 'plan_confirmation',
  slotId: null,
  context: {},
  title: `Decision ${id}`,
  description: 'Which one?',
  actions: [
    { id: 'yes', label: 'Yes', style: 'primary' },
    { id: 'no', label: 'No', style: 'danger' },
  ],
  createdAt: AT,
  ...extra,
});

/** The farm's one project: it owns the `TEAM` tickets and the `acme/wallet` pull requests. */
export const WALLET = {
  name: 'wallet',
  repoUrl: 'https://github.com/acme/wallet',
  jira: { project: 'TEAM' },
};

export const slot = (name: string, extra: Partial<SlotStatus> = {}): SlotStatus => ({
  slot: name,
  machine: 'alpha',
  platform: 'ios',
  project: 'wallet',
  health: { ssh: 'OK', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: 'OK' },
  branch: 'main',
  agent: 'idle',
  enabled: true,
  dispatchable: true,
  lifecycle: 'ready',
  phase: null,
  warm: true,
  taskId: null,
  taskFile: null,
  dispatchedAt: null,
  completedAt: null,
  runner: null,
  model: null,
  deviceName: null,
  taskPhase: null,
  taskStepProgress: null,
  ...extra,
});

export const run = (id: string, extra: Partial<RunListRow> = {}): RunListRow => ({
  id,
  familyId: id,
  lane: 'production',
  flowType: 'fix-bug',
  status: 'monitoring',
  project: 'wallet',
  ticketOrPr: 'TEAM-1',
  slotId: 'a-1',
  branch: 'fix/demo',
  taskFile: null,
  steps: [],
  decisions: [],
  metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
  createdAt: AT,
  updatedAt: AT,
  ...extra,
});
