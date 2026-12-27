/**
 * The Evidence tab's reading order, from the real screen and visual panel rendered with
 * `react-dom/server` over DOM stand-ins for `react-native`. Its other sections are markers: this
 * proves what comes first and what opens, not native layout.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';

import type { RecipeRunArtifactGroup, Run, RunArtifactManifestEntry } from '@farmslot/protocol';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const box = (tag: string) =>
  function Box({ children, testID }: Props) {
    return React.createElement(
      tag,
      { 'data-testid': testID },
      typeof children === 'function' ? null : children,
    );
  };
const marker = (name: string) =>
  function Marker({ children }: Props) {
    return React.createElement('section', { 'data-marker': name }, children);
  };
const none = () => null;

const primitives = { View: box('div'), Text: box('span'), Pressable: box('button') };
mock.module('react-native', {
  namedExports: { ...primitives, StyleSheet: { create: (sheet: unknown) => sheet } },
});
mock.module('react-native-reanimated', { defaultExport: { ScrollView: box('main') } });
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
});
mock.module('expo-router', {
  namedExports: { useLocalSearchParams: () => ({ id: 'run-1' }), useRouter: () => ({}) },
});

let tab = 'evidence';
let run: Run;
let recipeRuns: RecipeRunArtifactGroup[] = [];
const store = {
  client: null,
  status: 'connected',
  gatewayUrl: 'ws://gateway.test/ws',
  activeProfileHttpAuthHeaders: {},
  activeProfileId: 'profile',
  authorityEpoch: 1,
};

/** Each section the order is about, and the ones it is not, by the module that draws it. */
const modules: Record<string, Record<string, unknown>> = {
  '../../components/ResourceReadStatus': { ResourceReadStatus: none },
  '../../components/RunPipeline': { RunPipelineFull: marker('pipeline') },
  '../../components/TaskAcceptancePanel': { TaskAcceptancePanel: none },
  '../../components/TaskProgressPanel': { TaskProgressPanel: none },
  '../../components/ArtifactImage': {
    ArtifactImage: ({ uri }: { uri: string }) => React.createElement('img', { src: uri }),
  },
  '../../components/BeforeAfterPreview': { BeforeAfterPreview: marker('before-after') },
  '../../components/MediaViewer': { MediaViewer: none },
  '../../components/view-state': {
    useViewChoice: () => ['', () => undefined],
    useViewToggle: () => [false, () => undefined],
  },
  '../../hooks/useResourceQuery': {
    useResourceQuery: (query?: { method?: string }) =>
      query
        ? { status: 'ready', data: { recipeRuns, selectedRecipeRunId: null } }
        : { status: 'loading' },
  },
  '../../hooks/useRunOutputReport': { useRunOutputReport: () => ({ loading: false }) },
  '../../hooks/useRunResourcePosture': { useRunResourcePosture: () => ({ posture: null }) },
  '../../store/connection': {
    useConnectionStore: (select: (state: typeof store) => unknown) => select(store),
  },
  '../../store/held-connection': {
    heldConnectionCurrent: () => true,
    useHeldConnection: () => true,
  },
  '../../store/watchlist': { useWatchlistStore: () => [] },
  '../../lib/feedback': { showConfirm: none },
  '../../lib/resource-cache': { getResourceCache: () => undefined },
  '../../lib/run-collections': { assertNativeRunReady: none, retryNativeRuns: none },
  '../../lib/visual-claim-review': { recordVisualClaimReview: none },
  '../../lib/connection-authority': { currentFarmConnection: () => () => true },
  '../gate-review/components/gate-review-panels': { GateReviewEntryCard: marker('gate') },
  '../native-conversation/components/NativeWorkerLinks': {
    NativeWorkerLinks: marker('conversations'),
  },
  '../sources/SourceStatusSection': { SourceStatusSection: none },
  '../workspace-shared/CancelledRunSlotRelease': { CancelledRunSlotRelease: none },
  '../workspace-shared/review-package-tabs': { useReviewPackageTab: () => tab },
  '../workspace-shared/ReviewPublication': { ReviewPublication: none },
  './components/InteractiveOperatorPacketsPanel': { InteractiveOperatorPacketsPanel: none },
  './components/ReviewHistoryPanel': { ReviewHistoryPanel: marker('review-rounds') },
  './components/RunCostCard': { RunCostCard: marker('cost') },
  './components/RunDetailHeaderCard': { RunDetailHeaderCard: marker('header') },
  './components/RunDetailModals': { RunDetailModals: none },
  './components/RunDetailSkeleton': { RunDetailSkeleton: none },
  './components/RunEvalProvenanceCard': { RunEvalProvenanceCard: marker('eval-reference') },
  './components/RunPosturePanel': { RunPosturePanel: none },
  './use-cancelled-run-slot-release': { useCancelledRunSlotRelease: () => null },
  './use-run-detail-run': {
    useRunDetailRun: () => ({
      runObservation: { status: 'ready' },
      runActionable: true,
      listObservation: { status: 'ready' },
      fromList: false,
      run,
      row: run,
    }),
  },
  './use-run-live-capture-annotator': { useRunLiveCaptureAnnotator: () => ({}) },
};
for (const [specifier, namedExports] of Object.entries(modules))
  mock.module(specifier, { namedExports });
mock.module('../decision-workspace/DecisionWorkspaceScreen', { defaultExport: marker('decision') });

const documents = [
  'ac-matrix.md',
  'acceptance-status.json',
  'approach.md',
  ...Array.from({ length: 140 }, (_, i) => `audit-${String(i).padStart(3, '0')}.json`),
].map((name) => ({ path: `artifacts/${name}`, purpose: 'other' }));

const attempt = (id: string, names: string[], promoted = false): RecipeRunArtifactGroup => ({
  id,
  label: id,
  groupKind: promoted ? 'latest-valid' : 'live-run',
  promoted,
  status: promoted ? 'pass' : 'fail',
  source: 'recipe-run-artifacts',
  selectionReason: 'latest-run',
  isStale: false,
  recipeRunId: id,
  artifactRoot: `/farm/tasks/T-1/artifacts/recipe-runs/${id}`,
  artifactManifest: names.map((name) => ({ path: `artifacts/${name}`, purpose: 'other' })),
  recipeJson: null,
  recipeQualityArtifact: null,
  qualityReport: null,
  workerLearnings: null,
});

function finishedRun(manifest: RunArtifactManifestEntry[]): Run {
  return {
    id: 'run-1',
    familyId: 'run-1',
    lane: 'production',
    flowType: 'dev',
    mode: 'autonomous',
    status: 'done',
    project: 'farmslot',
    ticketOrPr: 'T-1',
    slotId: null,
    branch: null,
    taskFile: '/farm/tasks/T-1/TASK.md',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'claude', model: 'sonnet' },
    output: {
      capturedAt: '2026-12-27T10:00:00.000Z',
      workerFinished: true,
      artifactManifest: manifest,
      manifestDigest: 'digest',
      reportPath: 'artifacts/approach.md',
    },
    createdAt: '2026-12-27T09:00:00.000Z',
    updatedAt: '2026-12-27T10:00:00.000Z',
  };
}

/** Loaded once every stand-in above is in place. */
async function render(): Promise<string> {
  const { default: RunDetailScreen } = await import('./RunDetailScreen');
  const { renderToStaticMarkup } = await import('react-dom/server');
  return renderToStaticMarkup(React.createElement(RunDetailScreen));
}

function inOrder(markup: string, needles: string[]): void {
  let from = -1;
  for (const needle of needles) {
    const at = markup.indexOf(needle, from + 1);
    assert.ok(at > from, `${needle} is missing or out of order`);
    from = at;
  }
}

test('captures lead the Evidence tab; reports, conversations and cost follow', async () => {
  tab = 'evidence';
  recipeRuns = [
    attempt('r1', ['old.png']),
    attempt('r2', ['balance.png', 'receipt.png', 'flow.mp4'], true),
  ];
  run = finishedRun([
    ...documents,
    ...['r1/old.png', 'r2/balance.png', 'r2/receipt.png', 'r2/flow.mp4'].map((name) => ({
      path: `artifacts/recipe-runs/${name}`,
      purpose: 'other',
    })),
  ]);
  const markup = await render();
  inOrder(markup, [
    'data-marker="header"',
    'companion-run-visual-proof',
    '3 screenshots · 1 video',
    'balance.png',
    'receipt.png',
    'companion-run-visual-video',
    'old.png',
    'data-marker="review-rounds"',
    'companion-run-results-read-report',
    'companion-run-reports',
    'ac-matrix.md',
    'All files (147)',
    'data-marker="eval-reference"',
    'data-marker="conversations"',
    'data-marker="cost"',
  ]);
  assert.equal(markup.match(/<img/g)?.length, 3, 'every screenshot is a real image');
  assert.equal(markup.match(/ac-matrix\.md/g)?.length, 1, 'a report is listed once');
  assert.doesNotMatch(markup, /DOCUMENT|Gate tab/);
});

test('a run without captures says so on one line, still ahead of the cost', async () => {
  recipeRuns = [];
  run = finishedRun(documents);
  const markup = await render();
  inOrder(markup, [
    'No visual captures in this run.',
    'companion-run-reports',
    'data-marker="cost"',
  ]);
  assert.doesNotMatch(markup, /<img/);
});

test('the Timeline tab keeps the run’s metadata at its top and shows no captures', async () => {
  tab = 'timeline';
  const markup = await render();
  inOrder(markup, ['data-marker="header"', 'data-marker="cost"', 'data-marker="review-rounds"']);
  assert.doesNotMatch(markup, /companion-run-visual-proof/);
});
