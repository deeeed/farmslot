import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

mock.module('../../gateway-client.js', {
  namedExports: { gateway: { request: async () => ({}), subscribe: () => () => {} } },
});
mock.module('./review-history-panel.js', { namedExports: {} });
mock.module('../slot-view/worker-session-history.js', { namedExports: {} });
mock.module('../shared/workspace-pin.js', { namedExports: {} });
mock.module('../shared/cancelled-run-slot-release.js', { namedExports: {} });
mock.module('../shared/hydrating-placeholder.js', { namedExports: {} });

const memory = new Map<string, string>();
Object.assign(globalThis, {
  location: new URL('http://localhost/#'),
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  },
});

const { renderRunDetailView } = await import('./run-detail-renderers.js');
const { litText } = await import('../../testing/lit-text.js');

function findClickByTestId(value: unknown, testId: string): (() => void) | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findClickByTestId(entry, testId);
      if (found) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object' || !('strings' in value) || !('values' in value)) {
    return undefined;
  }
  const tpl = value as { strings: readonly string[]; values: readonly unknown[] };
  if (tpl.strings.some((chunk) => chunk.includes(`data-testid="${testId}"`))) {
    const clickIdx = tpl.strings.findIndex((chunk) => chunk.trimEnd().endsWith('@click='));
    if (clickIdx >= 0 && typeof tpl.values[clickIdx] === 'function') {
      return tpl.values[clickIdx] as () => void;
    }
  }
  for (const nested of tpl.values) {
    const found = findClickByTestId(nested, testId);
    if (found) return found;
  }
  return undefined;
}

function makeReviewFailedRun(): Run {
  return {
    id: '55fcce14-0000-0000-0000-000000000001',
    familyId: '55fcce14-0000-0000-0000-000000000000',
    lane: 'production',
    flowType: 'dev',
    mode: 'autonomous',
    status: 'review-failed',
    project: 'metamask-mobile-farm',
    ticketOrPr: 'TAT-4801',
    slotId: 'macpro-mmt-3',
    branch: 'feat/tat-4801',
    taskFile: '/tmp/TASK.md',
    error: 'Missing environment variable: CODEX_LB_API_KEY',
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      {
        name: 'review',
        status: 'failed',
        detail: 'Missing environment variable: CODEX_LB_API_KEY',
        inputs: { reviewSelection: { runner: 'codex', model: 'gpt-6.2-sol' } },
      },
      { name: 'complete', status: 'skipped' },
    ],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      runner: 'claude',
      model: 'opus',
      disposition: 'fixed',
    },
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T11:48:58.000Z',
  };
}

function makeViewContext(
  run: Run,
  replayedSteps: string[],
): Parameters<typeof renderRunDetailView>[0] {
  return {
    embedded: true,
    run,
    prStatus: null,
    siblings: [],
    taskProgress: null,
    liveSpend: null,
    acceptanceStatus: null,
    acceptanceCriteria: null,
    acceptanceStatusError: null,
    acceptanceRowHeld: false,
    acceptanceEvidenceLinks: null,
    acceptanceEvidenceLinksError: null,
    acceptanceEvidenceHref: () => '#',
    acceptanceEvidenceOpen: () => {},
    selectedStep: null,
    selectedStepProgress: null,
    _hydrating: false,
    standInRow: null,
    _bootstrapFailed: false,
    _connectionStale: false,
    _directRunRefreshing: false,
    _directRunRefreshFailed: false,
    _directRunUnavailable: false,
    _rescueInProgress: false,
    _pendingConfirm: null,
    linkedTriageAssessmentId: '',
    onTriageDecisionLink: () => {},
    _showTerminal: false,
    _terminalContextId: '',
    _terminalRole: '',
    _actionsBlocked: () => false,
    _publicationActions: {},
    _retryReviewPublication: async () => {},
    _rescueLinkage: () => {},
    _confirmForceComplete: () => {},
    _confirmLifecycleAction: () => {},
    _requestCopilotRunDiagnosis: () => {},
    _rereviewLatestHead: () => {},
    _rereviewInFlight: false,
    _buildRerunAlongsideHref: () => '#dispatch',
    _slotBranchForRun: () => 'feat/tat-4801',
    _slotHealthForRun: () => null,
    _cancelledRunSlot: null,
    _setRunLinkedTickets: () => {},
    _setRunTags: () => {},
    _renderInteractiveDevGate: () => '',
    _currentCiStatus: () => null,
    _shouldShowCiStatus: () => false,
    _renderCiStatus: () => '',
    _renderVisualProof: () => '',
    _renderRunEvidence: () => '',
    _renderRunRecipe: () => '',
    _renderEvidenceOverlay: () => '',
    _renderPosture: () => '',
    postureSummary: '',
    _renderArtifactExplorer: () => '',
    panelOpen: () => true,
    togglePanel: () => {},
    _renderInteractivePackets: () => '',
    _renderAgentSessions: () => '',
    _onReplayStep: (stepName: string) => {
      replayedSteps.push(stepName);
    },
    renderGateSection: () => '',
    renderGrade: () => '',
    onStepSelect: () => {},
    onStepInspectorClose: () => {},
    toggleTerminal: () => {},
  };
}

test('run detail renders Review failed + impl: fixed badges, amber error box with reviewer attribution, and Retry review buttons wired to review replay', () => {
  const run = makeReviewFailedRun();
  const replayedSteps: string[] = [];
  const tpl = renderRunDetailView(makeViewContext(run, replayedSteps));
  const text = litText(tpl);

  assert.match(text, /Review failed/);
  assert.match(text, /impl: fixed/);
  assert.match(text, /data-testid="run-retry-review"/);
  assert.match(text, /class="error-box error-box-warn"/);
  assert.match(text, /Review step failed \(codex\/gpt-6\.2-sol\)/);
  assert.match(text, /Missing environment variable: CODEX_LB_API_KEY/);
  assert.match(text, /data-testid="run-error-retry-review"/);

  const headerRetryClick = findClickByTestId(tpl, 'run-retry-review');
  const errorBoxRetryClick = findClickByTestId(tpl, 'run-error-retry-review');
  assert.equal(typeof headerRetryClick, 'function', 'header Retry review button wires @click');
  assert.equal(typeof errorBoxRetryClick, 'function', 'error box Retry review button wires @click');
  headerRetryClick!();
  errorBoxRetryClick!();
  assert.deepEqual(replayedSteps, ['review', 'review']);
});

test('run detail omits Retry review when review-failed occurred at publication gate after review step succeeded', () => {
  const pubGateReviewFailed: Run = {
    ...makeReviewFailedRun(),
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'done' },
      { name: 'human-gate', status: 'failed', detail: 'Publication review failed' },
      { name: 'complete', status: 'skipped' },
    ],
  };
  const replayedSteps: string[] = [];
  const tpl = renderRunDetailView(makeViewContext(pubGateReviewFailed, replayedSteps));
  const text = litText(tpl);

  assert.doesNotMatch(text, /data-testid="run-retry-review"/);
  assert.doesNotMatch(text, /data-testid="run-error-retry-review"/);
});

test('run detail keeps Retry review for invalid pipeline review artifacts where review is done and later steps are skipped', () => {
  const invalidArtifactReviewFailed: Run = {
    ...makeReviewFailedRun(),
    error: 'Reviewer review-1 completed with an invalid result artifact',
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      {
        name: 'review',
        status: 'done',
        detail: 'Reviewer review-1 completed with an invalid result artifact',
      },
      { name: 'human-gate', status: 'skipped' },
      { name: 'complete', status: 'skipped' },
    ],
  };
  const replayedSteps: string[] = [];
  const tpl = renderRunDetailView(makeViewContext(invalidArtifactReviewFailed, replayedSteps));
  const text = litText(tpl);

  assert.match(text, /data-testid="run-retry-review"/);
  assert.match(text, /data-testid="run-error-retry-review"/);
  const headerClick = findClickByTestId(tpl, 'run-retry-review');
  assert.equal(typeof headerClick, 'function');
  headerClick!();
  assert.deepEqual(replayedSteps, ['review']);
});
