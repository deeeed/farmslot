/** The review case card over DOM stand-ins; it does not prove native layout. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { EvalDatasetCase } from '@farmslot/protocol';

const primitive = (tag: string) =>
  function Primitive({ children, testID }: { children?: React.ReactNode; testID?: string }) {
    return React.createElement(tag, { 'data-testid': testID }, children);
  };
mock.module('react-native', {
  namedExports: {
    View: primitive('div'),
    Text: primitive('span'),
    Pressable: primitive('button'),
    StyleSheet: { create: (sheet: unknown) => sheet, hairlineWidth: 1 },
    Platform: { OS: 'ios', select: (choices: Record<string, unknown>) => choices.ios },
  },
});

test('a review case shows its profile and pinned change; other cases show no range', async () => {
  const { CaseCard } = await import('./components/DatasetsSection');
  const entry: EvalDatasetCase = {
    version: 1,
    kind: 'eval-case',
    caseId: 'case-1',
    project: 'demo',
    taskProfile: 'review',
    source: { kind: 'git-ref', ref: 'main', repository: 'example/shop' },
    baseCommit: `1a2b3c4${'0'.repeat(33)}`,
    headCommit: `5d6e7f8${'0'.repeat(33)}`,
    problemStatement: 'Review the cart change',
    objectiveHash: 'digest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    candidateStrategies: [],
  };
  const render = (value: EvalDatasetCase) =>
    renderToStaticMarkup(React.createElement(CaseCard, { entry: value }));
  assert.match(render(entry), /<span>review<\/span>.*example\/shop · main.*1a2b3c4\.\.5d6e7f8/);
  assert.doesNotMatch(render({ ...entry, taskProfile: 'dev' }), /1a2b3c4/);
});
