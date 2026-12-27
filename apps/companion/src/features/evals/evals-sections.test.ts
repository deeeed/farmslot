/** What the live cards say and open, over DOM stand-ins; it does not prove native layout. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createViewStateContext, type RunListRow } from '@farmslot/protocol';

import { toggleComparedTrial } from './compared-trials';
import { evalsListModel } from './evals-lists';

const presses = new Map<string, () => void>();
function primitive(tag: string) {
  return function Primitive(props: {
    children?: React.ReactNode;
    testID?: string;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) {
    const name = props.testID ?? props.accessibilityLabel;
    if (name && props.onPress) presses.set(name, props.onPress);
    return React.createElement(tag, { 'data-testid': props.testID }, props.children);
  };
}
mock.module('react-native', {
  namedExports: {
    View: primitive('div'),
    Text: primitive('span'),
    Pressable: primitive('button'),
    StyleSheet: { create: (sheet: unknown) => sheet, hairlineWidth: 1 },
    Linking: { openURL: async () => undefined },
    Platform: { OS: 'ios', select: (choices: Record<string, unknown>) => choices.ios },
  },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: () => null } });
mock.module('../../lib/feedback', { namedExports: { toast: { error: () => undefined } } });

const trial = (id: string, status: string, trialLabel: string, used: number) =>
  ({
    id,
    status,
    project: 'demo',
    familyId: 'family-1',
    ticketOrPr: 'EVAL-1',
    flowType: 'fix-bug',
    createdAt: '2026-01-01T00:00:00.000Z',
    metrics: { runner: 'codex', model: 'gpt-5.5' },
    engineState: {
      evalExperiment: {
        display: {
          caseLabel: 'example/shop#1',
          sourceKind: 'merged-pr',
          sourceTitle: 'fix: cart total',
          trialLabel,
          armLibraries: ['core'],
          blind: true,
        },
        fixRounds: { max: 3, used, state: 'running' },
      },
    },
  }) as RunListRow;

function listModel(list: 'live' | 'scorecards', runs: readonly RunListRow[], query = '') {
  const view = createViewStateContext({
    read: () => new URLSearchParams(query),
    write: () => undefined,
    subscribe: () => () => undefined,
  });
  return evalsListModel({ list, runs, datasets: [], cases: [], trials: [] }, view);
}

test('one experiment is one card: its source once, each arm with its own round and run', async () => {
  const { LiveSection } = await import('./components/LiveSection');
  const runs = [trial('run-1', 'running', 'First arm', 0), trial('run-2', 'failed', 'Second', 1)];
  const opened: string[] = [];
  const { rows, filters } = listModel('live', runs);
  const model = {
    filters,
    state: { rows, runsLoading: false },
    actions: {
      openRun: (id: string) => opened.push(`run ${id}`),
      openFamily: (id: string) => opened.push(`family ${id}`),
      clearFilters: () => undefined,
    },
  };
  const html = renderToStaticMarkup(React.createElement(LiveSection, model));
  const count = (text: string) => html.split(text).length - 1;
  assert.equal(count('evals-live-group'), 1);
  assert.equal(count('BLIND'), 1);
  assert.equal(count('example/shop#1'), 1);
  assert.equal(count('First arm'), 1);
  assert.match(html, /Fix round 1\/3/);
  assert.match(html, /Fix round 2\/3/);
  presses.get('evals-arm-run-2')?.();
  presses.get('Open run family')?.();
  assert.deepEqual(opened, ['run run-2', 'family family-1']);
});

test('a live search with no match says how many trials it hides and offers the way back', async () => {
  const { LiveSection } = await import('./components/LiveSection');
  const runs = [trial('run-1', 'running', 'First arm', 0), trial('run-2', 'failed', 'Second', 1)];
  const { rows, filters } = listModel('live', runs, 'q=nothing');
  let cleared = 0;
  const model = {
    filters,
    state: { rows, runsLoading: false },
    actions: {
      openRun: () => undefined,
      openFamily: () => undefined,
      clearFilters: () => cleared++,
    },
  };
  const html = renderToStaticMarkup(React.createElement(LiveSection, model));
  assert.match(html, /No trials match\. 2 hidden by filters\./);
  assert.doesNotMatch(html, /evals-live-group/);
  presses.get('evals-clear-filters')?.();
  assert.equal(cleared, 1);
});

test('an unreadable benchmark archive leaves the live scorecards up', async () => {
  const { ScorecardsSection } = await import('./components/ScorecardsSection');
  const runs = [trial('run-1', 'running', 'First arm', 0), trial('run-2', 'failed', 'Second', 1)];
  const { rows, filters } = listModel('scorecards', runs);
  const error = { code: 'BENCHMARK_SOURCE_UNREADABLE', message: 'x' };
  const model = {
    filters,
    state: {
      rows,
      compared: ['bench-1'],
      comparison: { status: 'loading' as const },
      bench: { status: 'error' as const, error },
    },
    actions: { clearFilters: () => undefined, toggleCompared: () => undefined },
  };
  const html = renderToStaticMarkup(React.createElement(ScorecardsSection, model));
  assert.match(html, /evals-live-scorecards/);
  assert.match(html, /2 trials · 1 active · 0 done · 1 failed/);
  assert.match(html, /evals-bench-notice/);
  // A comparison a link asks for shows without any listed record.
  assert.match(html, /Reading comparison/);
});

test('a third compared trial replaces the oldest', () => {
  assert.deepEqual(toggleComparedTrial([], 'a'), ['a']);
  assert.deepEqual(toggleComparedTrial(['a', 'b'], 'c'), ['b', 'c']);
  assert.deepEqual(toggleComparedTrial(['b', 'c'], 'b'), ['c']);
});
