import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  collapsibleHeaderScrollStub,
  collapsibleHeaderStub,
} from '../../components/collapsible-header.fixtures';

import type { AnalyticsScreenModel } from './use-analytics-controller';

const box = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
  React.createElement('div', { 'data-testid': testID }, children);
const marker = (name: string) => () => React.createElement('div', { 'data-testid': name });

mock.module('react-native', {
  namedExports: {
    ActivityIndicator: marker('spinner'),
    Pressable: box,
    RefreshControl: marker('refresh'),
    ScrollView: box,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: box,
    View: box,
  },
});
mock.module('react-native-reanimated', { defaultExport: { ScrollView: box } });
mock.module('../../components/CollapsibleHeader', { namedExports: collapsibleHeaderStub(box) });
mock.module('../../components/use-collapsible-header-scroll', {
  namedExports: collapsibleHeaderScrollStub(),
});
mock.module('../../components/FallbackHeaderBack', {
  namedExports: { FallbackHeaderBack: marker('back') },
});
mock.module('../../components/ResourceReadStatus', {
  namedExports: { ResourceReadStatus: marker('read-status') },
});
mock.module('./components/AnalyticsControls', {
  namedExports: { AnalyticsControls: marker('controls') },
});
mock.module('./components/CostSections', { namedExports: { CostSections: marker('cost') } });
mock.module('./components/OpsSections', { namedExports: { OpsSections: marker('ops') } });

const noop = () => undefined;
const actions: AnalyticsScreenModel['actions'] = {
  setView: noop,
  setRange: noop,
  setMetric: noop,
  toggleProject: noop,
  setProjects: noop,
  toggleOpsFilter: noop,
  clearFilters: noop,
  openRun: noop,
  retry: noop,
  pullToRefresh: noop,
};

const none = { n: 0, p50: null, p90: null, max: null };
const emptyResult: NonNullable<AnalyticsScreenModel['state']['observation']['data']> = {
  generatedAt: '2026-12-19T00:00:00.000Z',
  matchedRuns: 0,
  scannedRuns: 0,
  parseFailures: 0,
  byStatus: {},
  byModel: {},
  tokensByModel: {},
  tokens: none,
  byRunner: {},
  byTemplate: {},
  bottleneck: [],
  wall: none,
  idle: none,
  failureByStep: {},
  failureByReason: {},
  reviewLoops: { distribution: {}, p50: null, p90: null, max: null },
  ci: { resultBreakdown: {}, pollCount: none, inlineFixAttempts: none },
  nudges: { avg: 0, zeroRate: 0, byModel: {} },
  dimensions: { projects: [], hosts: [], flowTypes: [], runners: [], models: [] },
};

async function render(
  state: Pick<AnalyticsScreenModel['state'], 'observation' | 'body'>,
): Promise<string> {
  const { AnalyticsScreen } = await import('./AnalyticsScreen');
  return renderToStaticMarkup(
    React.createElement(AnalyticsScreen, {
      actions,
      state: {
        bottomPadding: 0,
        selection: { view: 'ops', range: '7d', projects: [], from: '', to: '' },
        metric: 'value',
        projectOptions: [],
        opsFilters: [],
        hasFilters: false,
        refreshing: false,
        ...state,
      },
    }),
  );
}

test('a saved empty result still reports that its refresh failed', async () => {
  const markup = await render({
    observation: {
      status: 'stale',
      data: emptyResult,
      error: { code: 'TIMEOUT', message: 'timed out' },
    },
    body: { kind: 'message', tone: 'empty', title: 'No runs match' },
  });
  assert.match(markup, /analytics-empty/);
  assert.match(markup, /read-status/);
  // The collapsible header bar leads, and the large title sits above the controls it scrolls with.
  const order = [
    'collapsible-header-bar',
    'data-testid="back"',
    'companion-large-title',
    'data-testid="controls"',
  ].map((id) => markup.indexOf(id));
  assert.ok(
    order.every((at) => at >= 0),
    'bar, back, title and controls are all on screen',
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
});

test('a read with nothing to show reports its error once, with a retry', async () => {
  const markup = await render({
    observation: { status: 'stale', error: { code: 'TIMEOUT', message: 'timed out' } },
    body: {
      kind: 'message',
      tone: 'error',
      title: 'Could not read analytics',
      detail: 'timed out',
      retry: true,
    },
  });
  assert.doesNotMatch(markup, /read-status/);
  assert.match(markup, /analytics-retry/);
});
