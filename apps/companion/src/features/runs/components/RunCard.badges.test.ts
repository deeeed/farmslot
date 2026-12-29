import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { RunListRow } from '@farmslot/protocol';
import { flowColor } from '@farmslot/theme';

import { createOpenSwipeRowTracker } from './swipe-to-archive-model';

interface BoxProps {
  children?: ReactNode;
  accessibilityLabel?: string;
  style?: unknown;
}

/** Keeps the text color, which is what tells one flow badge from another. */
const Box = ({ children, accessibilityLabel, style }: BoxProps) => {
  const { color } = Object.assign({}, ...[style].flat(3)) as { color?: string };
  return React.createElement(
    'div',
    { 'aria-label': accessibilityLabel, 'data-color': color },
    children,
  );
};
const nothing = () => null;

mock.module('react-native', {
  namedExports: {
    Pressable: Box,
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Text: Box,
    View: Box,
  },
});
mock.module('expo-router', { namedExports: { useRouter: () => ({ push: nothing }) } });
mock.module('./SwipeToArchiveRow', { namedExports: { SwipeToArchiveRow: Box } });
mock.module('../../../components/BeforeAfterPreview', {
  namedExports: { BeforeAfterPreview: nothing },
});
mock.module('../../../components/EvalRunIdentity', { namedExports: { EvalRunIdentity: nothing } });
mock.module('../../../components/RunLinkedTickets', {
  namedExports: { RunLinkedTickets: nothing },
});
mock.module('../../../components/RunPipeline', {
  namedExports: {
    RunElapsedTime: nothing,
    RunPipelineLiveContext: React.createContext(false),
    RunPipelineMini: nothing,
  },
});
mock.module('../../../components/RunTitle', { namedExports: { RunTitle: nothing } });
mock.module('../../../components/ui/LivePulseDot', { namedExports: { LivePulseDot: nothing } });
mock.module('./ProjectBadge', { namedExports: { ProjectBadge: nothing } });
mock.module('./RunEvidenceSignals', { namedExports: { RunEvidenceSignals: nothing } });

const plain: RunListRow = {
  id: 'a',
  familyId: 'a',
  parentRunId: null,
  lane: 'production',
  project: 'demo',
  ticketOrPr: 'APP-1',
  flowType: 'dev',
  status: 'done',
  slotId: null,
  branch: null,
  taskFile: null,
  steps: [],
  decisions: [],
  metrics: { nudgeCount: 0, runner: null, model: null },
  createdAt: '2026-12-06T12:00:00Z',
  updatedAt: '2026-12-06T12:00:00Z',
};
const display = {
  caseId: 'case-1',
  caseLabel: 'acme/app#1',
  sourceKind: 'merged-pr' as const,
  armLibraries: [],
  blind: true,
  taskSummary: 'Task',
};
const trial = (
  flowType: RunListRow['flowType'],
  evalDisplay: NonNullable<
    NonNullable<NonNullable<RunListRow['engineState']>['evalExperiment']>['display']
  > = display,
): RunListRow => ({
  ...plain,
  flowType,
  lane: 'comparison',
  ticketOrPr: 'EVAL-0123456789AB',
  engineState: { evalExperiment: { display: evalDisplay } },
});

/** Every badge of the mounted card that names a flow or an eval, as `text color`. */
async function badges(run: RunListRow): Promise<string[]> {
  const { RunCard } = await import('./RunCard');
  const html = renderToStaticMarkup(
    React.createElement(RunCard, {
      run,
      familyRunIndex: 0,
      familyRunCount: 1,
      isFamilyRoot: true,
      isLastFamilyRun: true,
      gatewayUrl: 'ws://gateway.test/ws',
      artifactAuthHeaders: {},
      canArchive: false,
      archiving: false,
      watched: false,
      openRows: createOpenSwipeRowTracker(),
      onToggleWatch: () => undefined,
      onArchive: () => undefined,
    }),
  );
  return [...html.matchAll(/data-color="([^"]+)">((?:EVAL|DEV|QA|glm)[^<]*)</g)].map(
    ([, color, text]) => `${text} ${color}`,
  );
}

test('an eval card names its trial once, in the color of that kind of work', async () => {
  const reviewRange = { baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) };
  assert.deepEqual(await badges(trial('dev', { ...display, reviewRange })), [
    'EVAL · REVIEW #06b6d4',
  ]);
  assert.deepEqual(await badges(trial('qa')), ['EVAL · QA #14b8a6']);
  assert.deepEqual(await badges(trial('qa', { ...display, blind: false })), ['EVAL · QA #14b8a6']);
  assert.deepEqual(await badges(trial('dev')), [`EVAL · DEV ${flowColor('dev')}`]);
  assert.deepEqual(await badges(trial('fix-bug')), [`EVAL · BUG ${flowColor('fix-bug')}`]);
});

test('other runs keep their flow badge, and a plain comparison its EVAL marker', async () => {
  assert.deepEqual(await badges(plain), [`DEV ${flowColor('dev')}`]);
  const compared = await badges({ ...plain, lane: 'comparison', variant: 'glm' });
  assert.equal(compared[0], `DEV ${flowColor('dev')}`);
  assert.match(compared[1], /^EVAL · glm /);
  const variant = await badges({ ...trial('dev'), variant: 'glm' });
  assert.equal(variant[0], `EVAL · DEV ${flowColor('dev')}`);
  assert.match(variant[1], /^glm /);
});
