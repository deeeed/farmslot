import { formatContextTokens } from '../client-cache/native-context-meter.js';
import type { WorkPanelTab } from '../client-cache/work-panel-field.js';
import { formatBytes, formatDuration } from '../format.js';
import type { NativeSessionInfo, NativeWorkspaceChangesResult } from '../rpc/native-session.js';
import {
  NATIVE_SESSION_WORK_STEP_WORDS,
  type NativeSessionObservableWork,
  type NativeSessionObservableWorkStepStatus,
  type NativeSessionObservableWorkView,
  nativeSessionObservableWorkView,
} from '../rpc/native-session-observable-work.js';
import type {
  NativeSessionWorkAsk,
  NativeSessionWorkDetail,
  NativeSessionWorkGit,
  NativeSessionWorkProof,
  NativeSessionWorkReadParams,
  NativeSessionWorkStepDetail,
} from '../rpc/native-session-work-detail.js';

import type { NativeSessionAnalytics } from './session-analytics-derive.js';
import { formatAnalyticsUsd } from './session-analytics-pricing.js';
import { DEFAULT_NATIVE_SESSION_HEALTH_POLICY } from './session-health.js';
import type { WorkPick } from './work-history.js';
import { WORK_STATE_TONES, type WorkTone } from './work-tones.js';

// What the Work Inspector says, worded once for Command Center's drawer and Companion's sheet.

export interface WorkFact {
  label: string;
  value: string;
  tone: WorkTone;
}

const sha7 = (sha: string | undefined) => sha?.slice(0, 7) ?? '';
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

/**
 * Names what the row last showed, so a changed unit, another HEAD or a finished turn is a new
 * read of the detail and nothing else is. A past unit is read again each time it is picked.
 */
export function workReadParams(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'state' | 'turnCount'>,
  { id, updatedAt, seq, freshness, headSha, unitCount }: NativeSessionObservableWork,
  { artifact, pick }: { artifact?: string; pick?: WorkPick } = {},
): NativeSessionWorkReadParams {
  return {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    revision: [
      id,
      // The clock can repeat or go back; `seq` cannot.
      seq ?? '',
      updatedAt,
      freshness ?? '',
      headSha ?? '',
      unitCount ?? '',
      session.state,
      session.turnCount ?? 0,
      ...(pick ? [pick.at] : []),
    ].join(':'),
    ...(artifact ? { artifact } : {}),
    ...(pick ? { unitId: pick.id } : {}),
  };
}

/**
 * Whether the detail was read at the very revision and commit the row shows. While it is not, the
 * node's judgement in one says nothing about the other.
 */
export function workDetailIsCurrent(
  work: NativeSessionObservableWork,
  { summary }: NativeSessionWorkDetail,
): boolean {
  const keys = ['id', 'seq', 'updatedAt', 'freshness', 'headSha'] as const;
  return keys.every((key) => summary[key] === work[key]);
}

/**
 * What a held detail may still say beside a newer row: everything but its open question, which the
 * row alone can vouch for. The proof is handled by `workProofView`.
 */
export function heldWorkDetail(
  work: NativeSessionObservableWork,
  detail: NativeSessionWorkDetail | null | undefined,
): NativeSessionWorkDetail | undefined {
  if (!detail || detail.summary.id !== work.id) return undefined;
  if (workDetailIsCurrent(work, detail)) return detail;
  return { ...detail, asks: detail.asks.filter(({ status }) => status !== 'open') };
}

export function workProofPill(
  work: NativeSessionObservableWork,
): { label: string; tone: WorkTone } | undefined {
  if (work.verifiedPass)
    return { label: work.headSha ? `Verified @ ${sha7(work.headSha)}` : 'Verified', tone: 'ok' };
  if (work.freshness === 'stale') return { label: 'Stale', tone: 'warn' };
  return work.freshness ? { label: 'Not verified', tone: 'muted' } : undefined;
}

export interface WorkInspectorHeader extends NativeSessionObservableWorkView {
  title: string;
  stateTone: WorkTone;
  proof?: { label: string; tone: WorkTone };
  /** `node · branch`. */
  place: string;
  /** `4/7 steps`, or empty without a plan. */
  progressText: string;
  openAsk?: NativeSessionWorkAsk;
}

export function workInspectorHeader(
  work: NativeSessionObservableWork,
  detail: NativeSessionWorkDetail | undefined,
  node: string,
): WorkInspectorHeader {
  const view = nativeSessionObservableWorkView(work);
  const proof = workProofPill(work);
  const branch =
    detail?.git?.branch ?? (detail?.git ? `detached @ ${sha7(detail.git.headSha)}` : '');
  // The row knows of an open question before the detail read of it arrives.
  const openAsk =
    detail?.asks.find(({ status }) => status === 'open') ??
    (work.ask && {
      id: 'open',
      status: 'open' as const,
      prompt: work.ask.text,
      options: [],
      at: '',
    });
  return {
    ...view,
    title: work.title,
    stateTone: WORK_STATE_TONES[work.state],
    ...(proof ? { proof } : {}),
    place: [node, branch].filter(Boolean).join(' · '),
    progressText: view.counts ? `${view.counts} steps` : '',
    ...(openAsk ? { openAsk } : {}),
  };
}

export interface WorkStepCard {
  id: string;
  title: string;
  status: NativeSessionObservableWorkStepStatus;
  mark: string;
  tone: WorkTone;
  /** `Done · 3 files`. */
  caption: string;
  duration: string;
  note?: string;
  window?: { startedAt?: string; finishedAt?: string };
  evidence: string[];
  files: string[];
  /** There is something to open besides the title. */
  expandable: boolean;
}

export const WORK_STEP_TONES: Readonly<Record<NativeSessionObservableWorkStepStatus, WorkTone>> = {
  pending: 'muted',
  in_progress: 'accent',
  done: 'ok',
  skipped: 'muted',
  failed: 'fail',
};

function stepDuration(step: NativeSessionWorkStepDetail, now: number): string {
  const start = Date.parse(step.startedAt ?? '');
  const end = step.status === 'in_progress' ? now : Date.parse(step.finishedAt ?? '');
  const ms = end - start;
  // Under a second the step was only reported, not worked on.
  return ms >= 1_000 ? formatDuration(ms, { style: ms < 60_000 ? 'seconds' : 'minutes' }) : '';
}

export function workStepCards(
  work: NativeSessionObservableWork,
  detail: NativeSessionWorkDetail | undefined,
  now: number,
): WorkStepCard[] {
  const details = new Map(detail?.steps.map((step) => [step.id, step]));
  // The row says where each step is; a held detail only adds what was written about it.
  const steps = (work.steps ?? []).map(
    (step): NativeSessionWorkStepDetail => ({
      ...details.get(step.id),
      ...step,
    }),
  );
  return steps.map((step) => {
    const { mark, statusLabel } = NATIVE_SESSION_WORK_STEP_WORDS[step.status];
    const { note, startedAt, finishedAt, evidence = [], files = [] } = step;
    return {
      id: step.id,
      title: step.title,
      status: step.status,
      mark,
      tone: WORK_STEP_TONES[step.status],
      caption: [statusLabel, files.length ? plural(files.length, 'file') : '']
        .filter(Boolean)
        .join(' · '),
      duration: stepDuration(step, now),
      ...(note ? { note } : {}),
      ...(startedAt || finishedAt
        ? { window: { ...(startedAt ? { startedAt } : {}), ...(finishedAt ? { finishedAt } : {}) } }
        : {}),
      evidence,
      files,
      expandable: Boolean(note || startedAt || finishedAt || evidence.length || files.length),
    };
  });
}

export interface WorkProofView {
  binding: { title: string; text: string; tone: WorkTone };
  /** Checked by the node that owns the worktree. */
  nodeChecks: WorkFact[];
  /** Reported by the agent, and labelled so. */
  reported: WorkFact[];
  reasons: string[];
}

const BYTES: Readonly<Record<NativeSessionWorkProof['byteIntegrity'], [string, WorkTone]>> = {
  verified: ['Match their digests', 'ok'],
  mismatch: ['Changed since capture', 'fail'],
  unresolved: ['Not readable here', 'muted'],
};
const TARGET: Readonly<Record<NativeSessionWorkProof['targetMatch'], [string, WorkTone]>> = {
  match: ['Is HEAD', 'ok'],
  mismatch: ['Is not HEAD', 'warn'],
  unknown: ['Not known', 'muted'],
};
const OUTCOME: Readonly<Record<NativeSessionWorkProof['executionOutcome'], [string, WorkTone]>> = {
  passed: ['Passed', 'ok'],
  failed: ['Failed', 'fail'],
  unverified: ['Not verified', 'muted'],
};
const CHECK_TONES = { pass: 'ok', fail: 'fail', warn: 'warn', pending: 'accent' } as const;
const CHECK_WORDS = { pass: 'Pass', fail: 'Fail', warn: 'Warning', pending: 'Pending' } as const;
const VERDICTS = {
  approved: ['Approved', 'ok'],
  changes_requested: ['Changes requested', 'fail'],
  commented: ['Commented', 'muted'],
} as const;

function bindingOf(
  work: NativeSessionObservableWork,
  proof: NativeSessionWorkProof,
  current: boolean,
): WorkProofView['binding'] {
  if (!current)
    return {
      title: 'Updating',
      text: 'The unit or its branch moved after this proof was read.',
      tone: 'muted',
    };
  const proved = sha7(proof.headSha ?? proof.run?.headSha);
  const head = sha7(work.headSha);
  if (work.verifiedPass)
    return {
      title: `Verified @ ${head || proved}`,
      text: 'The evidence is intact, was made on this commit and its command passed.',
      tone: 'ok',
    };
  if (work.freshness === 'stale')
    return {
      title: 'Stale',
      text: `Proved ${proved ? `@ ${proved}` : 'on another commit'}, but HEAD is ${head || 'elsewhere'} now. Prove it again.`,
      tone: 'warn',
    };
  return {
    title: 'Not verified',
    text: proof.run?.dirty
      ? 'The command ran on uncommitted changes, so it stands for no commit.'
      : 'This node could not establish a pass for this commit.',
    tone: proof.executionOutcome === 'failed' ? 'fail' : 'muted',
  };
}

export function workProofView(
  work: NativeSessionObservableWork,
  detail: NativeSessionWorkDetail,
  proof: NativeSessionWorkProof,
): WorkProofView {
  const current = workDetailIsCurrent(work, detail);
  const fact = (label: string, [value, tone]: readonly [string, WorkTone]): WorkFact => ({
    label,
    value,
    tone,
  });
  const { breakPaths, reviewVerdict } = proof;
  return {
    binding: bindingOf(work, proof, current),
    nodeChecks: !current
      ? []
      : [
          fact('Evidence files', BYTES[proof.byteIntegrity]),
          fact('Proved commit', TARGET[proof.targetMatch]),
          fact('Command', OUTCOME[proof.executionOutcome]),
        ],
    reported: [
      ...(proof.checks ?? []).map(({ name, status, detail }) =>
        fact(name, [
          detail ? `${CHECK_WORDS[status]} · ${detail}` : CHECK_WORDS[status],
          CHECK_TONES[status],
        ]),
      ),
      ...(breakPaths
        ? [
            fact('Break paths', [
              `${breakPaths.caught}/${breakPaths.total} caught`,
              breakPaths.caught === breakPaths.total ? 'ok' : 'fail',
            ]),
          ]
        : []),
      ...(reviewVerdict ? [fact('Review', VERDICTS[reviewVerdict])] : []),
    ],
    reasons: current ? proof.reasons : [],
  };
}

const SIGNATURE_KINDS = { ssh: 'SSH', gpg: 'GPG', x509: 'X.509' } as const;

export interface WorkGitView {
  signature: { label: string; tone: WorkTone };
  /** `3 commits ahead of origin/main`. */
  ahead: string;
  diff?: { added: number; deleted: number; files: string; addedPercent: number };
  dirty: string;
}

export function workGitView(
  git: NativeSessionWorkGit,
  /** The files shown beside it, where they are the workspace's own list. */
  changes?: Pick<NativeWorkspaceChangesResult, 'files' | 'truncated'>,
): WorkGitView {
  const { kind, status } = git.signature;
  const signed = kind === 'none' ? 'Unsigned' : `${SIGNATURE_KINDS[kind]} signed`;
  const signature = {
    label:
      status === 'invalid'
        ? 'Bad signature'
        : status === 'valid'
          ? `${signed} · valid`
          : status === 'present'
            ? `${signed} · key not checked`
            : signed,
    tone: ({ valid: 'ok', invalid: 'fail', present: 'accent', none: 'muted' } as const)[status],
  };
  const { diffstat, ahead, base } = git;
  const dirtyCount = changes ? changes.files.length : git.dirtyCount;
  const changed = diffstat ? diffstat.added + diffstat.deleted : 0;
  return {
    signature,
    ahead:
      ahead === undefined || !base
        ? 'No base branch to compare with'
        : `${plural(ahead, 'commit')} ahead of ${base}`,
    ...(diffstat
      ? {
          diff: {
            added: diffstat.added,
            deleted: diffstat.deleted,
            files: plural(diffstat.files, 'file'),
            addedPercent: changed ? Math.round((diffstat.added / changed) * 100) : 0,
          },
        }
      : {}),
    dirty: dirtyCount
      ? `${changes?.truncated ? 'At least ' : ''}${plural(dirtyCount, 'uncommitted file')}`
      : 'Working tree clean',
  };
}

/** Git's one-letter states of a changed file. */
export const WORK_DIRTY_WORDS: Readonly<Record<string, string>> = {
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type changed',
  U: 'conflict',
  '?': 'untracked',
};

/** Both columns of `git status --porcelain`, or the one letter a unit's reading keeps. */
export function workDirtyWord(status: string): string {
  const letter = ['U', 'D'].find((one) => status.includes(one)) ?? status.trim()[0] ?? '';
  return WORK_DIRTY_WORDS[letter] ?? status;
}

export const WORK_PR_CI = {
  pass: { label: 'CI passing', tone: 'ok' },
  fail: { label: 'CI failing', tone: 'fail' },
  pending: { label: 'CI running', tone: 'accent' },
} as const satisfies Record<string, { label: string; tone: WorkTone }>;

/**
 * Why the detail is missing. A node whose runtime predates this read refuses the method, and only
 * updating it helps.
 */
export function workDetailProblem(message: string | undefined, node: string): string | undefined {
  if (!message) return undefined;
  return /unknown (?:native session )?method/i.test(message)
    ? `Node ${node} runs an older Farmslot. Update it to see details; the steps are current.`
    : `Details could not be read: ${message}`;
}

/** The outcome of a resolved question in words, or what an open one waits for. */
export function workAskOutcome({ status, chosen, reply, options }: NativeSessionWorkAsk): string {
  const label = (key: string) => options.find((option) => option.key === key)?.label ?? key;
  if (chosen) return `Chose: ${label(chosen)}`;
  if (status === 'resolved') return 'Closed without an accepted answer';
  return reply ? `Answered: ${label(reply)} · the agent has to take it` : 'Waiting for an answer';
}

const JOURNAL_LIMIT = DEFAULT_NATIVE_SESSION_HEALTH_POLICY.journalWarnBytes;

/** The size of a journal large enough to mention, or undefined. */
export function largeJournalLabel(bytes: number | undefined): string | undefined {
  return bytes !== undefined && bytes > JOURNAL_LIMIT ? formatBytes(bytes) : undefined;
}

export interface WorkTelemetry {
  tiles: WorkFact[];
  journal?: { label: string; large: boolean };
}

export interface WorkTelemetryInput {
  session: Pick<NativeSessionInfo, 'startedAt' | 'journalBytes' | 'turnCount' | 'liveUsage'>;
  analytics?: Pick<
    NativeSessionAnalytics,
    'hasData' | 'totalTurns' | 'totalToolCalls' | 'totalTokens' | 'costUsd' | 'costSource'
  > | null;
  activeToolName?: string;
  now: number;
}

/** Numbers the session already reports. A tile it has no number for is left out. */
export function workTelemetry({
  session,
  analytics,
  activeToolName,
  now,
}: WorkTelemetryInput): WorkTelemetry {
  const known = analytics?.hasData ? analytics : undefined;
  const turns = session.turnCount ?? known?.totalTurns;
  const elapsed = now - Date.parse(session.startedAt ?? '');
  const cost = known?.costUsd ?? session.liveUsage?.costUsd;
  const tile = (label: string, value: string | undefined): WorkFact[] =>
    value === undefined ? [] : [{ label, value, tone: 'muted' }];
  const { journalBytes } = session;
  return {
    tiles: [
      ...tile('Turns', turns === undefined ? undefined : String(turns)),
      ...tile(
        'Tool calls',
        known?.totalToolCalls === undefined ? undefined : String(known.totalToolCalls),
      ),
      ...tile('Elapsed', elapsed >= 0 ? formatDuration(elapsed, { style: 'minutes' }) : undefined),
      ...tile('Tokens', known?.totalTokens ? formatContextTokens(known.totalTokens) : undefined),
      ...tile(
        known?.costSource === 'estimated' ? 'Cost (estimate)' : 'Cost',
        cost == null ? undefined : formatAnalyticsUsd(cost),
      ),
      ...(activeToolName
        ? [{ label: 'Active tool', value: activeToolName, tone: 'accent' as const }]
        : []),
    ],
    ...(journalBytes === undefined
      ? {}
      : {
          journal: {
            label: formatBytes(journalBytes),
            large: journalBytes > JOURNAL_LIMIT,
          },
        }),
  };
}

export interface WorkTabView {
  id: WorkPanelTab;
  label: string;
  count: string;
}

export function workTabs(
  work: NativeSessionObservableWork,
  detail: NativeSessionWorkDetail | undefined,
  prCount: number,
): WorkTabView[] {
  const { counts } = nativeSessionObservableWorkView(work);
  const checks = detail?.proof?.checks ?? [];
  const passed = checks.filter(({ status }) => status === 'pass').length;
  return [
    { id: 'steps', label: 'Steps', count: counts },
    { id: 'proofs', label: 'Proofs', count: checks.length ? `${passed}/${checks.length}` : '' },
    { id: 'git', label: 'Git & PRs', count: prCount ? String(prCount) : '' },
    { id: 'health', label: 'Asks & Health', count: work.ask ? '!' : '' },
  ];
}
