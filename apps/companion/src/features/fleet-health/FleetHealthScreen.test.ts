import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  createViewStateContext,
  type FleetHealthRefreshParams,
  type FleetHealthSnapshot,
  type FleetNodeHealth,
  type ViewStateField,
} from '@farmslot/protocol';

import {
  collapsibleHeaderScrollStub,
  collapsibleHeaderStub,
} from '../../components/collapsible-header.fixtures';

type Box = {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
  disabled?: boolean;
  onRefresh?: () => void;
};
const pressed = new Map<string, Box>();
const box = (props: Box & { refreshControl?: ReactNode }) => {
  if (props.testID) pressed.set(props.testID, props);
  return React.createElement(
    'div',
    { 'data-testid': props.testID },
    props.refreshControl,
    props.children,
  );
};
let pull: (() => void) | undefined;
mock.module('react-native', {
  // No Alert: anything that imports it fails here.
  namedExports: {
    Pressable: box,
    RefreshControl: ({ onRefresh }: Box) => {
      pull = onRefresh;
      return null;
    },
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
  namedExports: { FallbackHeaderBack: () => React.createElement('nav', { 'data-testid': 'back' }) },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ bottom: 0 }) },
});
mock.module('../../components/ui/ScalePressable', { namedExports: { ScalePressable: box } });
mock.module('../../components/ui/LivePulseDot', { namedExports: { LivePulseDot: box } });
mock.module('../../components/InlineSearchInput', { namedExports: { InlineSearchInput: box } });
const visited: string[] = [];
mock.module('expo-router', {
  namedExports: { useRouter: () => ({ push: (href: string) => visited.push(href) }) },
});
mock.module('expo-clipboard', { namedExports: { setStringAsync: async () => true } });

let params = new URLSearchParams();
const view = createViewStateContext({
  read: () => params,
  write: (next) => (params = next),
  subscribe: () => () => undefined,
});
mock.module('../../components/view-state', {
  namedExports: {
    useViewChoice: <T>(field: ViewStateField<T>) => [
      view.get(field),
      (next: T | ((held: T) => T)) =>
        view.set(
          field,
          typeof next === 'function' ? (next as (held: T) => T)(view.get(field)) : next,
        ),
    ],
  },
});

const AT = '2026-01-01T00:00:00.000Z';
const node = (machine: string, change: Partial<FleetNodeHealth> = {}): FleetNodeHealth => ({
  machine,
  online: true,
  connected: true,
  draining: false,
  build: { behind: false, freshness: 'current' },
  captureHelper: { status: 'ok', version: '0.4.2' },
  cli: [],
  parity: [],
  severity: 'healthy',
  reasons: [],
  ...change,
});
const snapshot: FleetHealthSnapshot = {
  epoch: 'one',
  revision: 1,
  generatedAt: AT,
  checkedAt: { fast: AT, parity: AT },
  errors: [],
  gateway: {
    severity: 'healthy',
    version: '1.2.3',
    protocolVersion: '7',
    uptimeSec: 60,
    drain: { draining: false },
    connectedNodes: 1,
    totalNodes: 2,
    checks: [],
  },
  nodes: [
    node('mini', {
      severity: 'warning',
      reasons: [{ severity: 'warning', text: 'Older than the gateway' }],
      build: { behind: true, freshness: 'behind', updateCommand: 'deploy mini' },
    }),
    node('studio', { severity: 'offline', online: false, connected: false }),
  ],
  incidents: [
    {
      id: '1',
      at: AT,
      kind: 'node-disconnected',
      severity: 'offline',
      machine: 'studio',
      summary: 'studio disconnected',
    },
  ],
};
const refreshes: (FleetHealthRefreshParams | undefined)[] = [];
const live = {
  snapshot: snapshot as FleetHealthSnapshot | undefined,
  connected: true,
  refreshing: false,
  error: '',
  refresh: (request?: FleetHealthRefreshParams) => void refreshes.push(request),
};
let state = live;
mock.module('./use-fleet-health', { namedExports: { useFleetHealth: () => state } });

async function render(): Promise<string> {
  pressed.clear();
  const { FleetHealthScreen } = await import('./FleetHealthScreen');
  return renderToStaticMarkup(React.createElement(FleetHealthScreen));
}
const press = (id: string) => {
  const target = pressed.get(id);
  assert.ok(target?.onPress, `${id} is on screen`);
  target.onPress();
};

test.beforeEach(() => {
  params = new URLSearchParams();
  refreshes.length = 0;
  state = live;
});

test('the screen shows the gateway, nodes and incidents, and a node expands in place', async () => {
  const markup = await render();
  // The collapsible header leads: back button in the bar, then the large title above the content.
  const order = ['data-testid="back"', 'companion-large-title', 'fleet-health-recheck'].map((id) =>
    markup.indexOf(id),
  );
  assert.ok(
    order.every((at) => at >= 0),
    'back, title and recheck are all on screen',
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  assert.match(markup, /v1\.2\.3 · protocol 7 · up 1m/);
  assert.match(markup, /studio disconnected/);
  assert.match(markup, /Older than the gateway/);
  assert.ok(markup.indexOf('fleet-health-node-studio') < markup.indexOf('fleet-health-node-mini'));
  assert.doesNotMatch(markup, /deploy mini/);
  press('fleet-health-toggle-mini');
  assert.equal(params.get('healthNodes'), 'mini');
  const open = await render();
  assert.match(open, /deploy mini/);
  assert.match(open, /0\.4\.2/);
  press('fleet-health-recheck-mini');
  assert.deepEqual(refreshes, [{ tier: 'parity', machine: 'mini' }]);
});

test('a filter chip keeps matching nodes and says when there are none', async () => {
  await render();
  press('fleet-health-filter-warnings');
  const warnings = await render();
  assert.match(warnings, /fleet-health-node-mini/);
  assert.doesNotMatch(warnings, /fleet-health-node-studio/);
  press('fleet-health-filter-healthy');
  assert.match(await render(), /No node matches this filter/);
});

test('recheck and pull-to-refresh ask for a full check, once', async () => {
  await render();
  press('fleet-health-recheck');
  pull?.();
  assert.equal(refreshes.length, 2);
  state = { ...live, refreshing: true };
  await render();
  pull?.();
  assert.equal(pressed.get('fleet-health-recheck')?.disabled, true);
  assert.equal(refreshes.length, 2);
});

test('failures and a lost connection are inline banners over the last snapshot', async () => {
  assert.doesNotMatch(await render(), /fleet-health-error/);
  state = { ...live, error: 'probe broke' };
  const failed = await render();
  assert.match(failed, /fleet-health-error/);
  assert.match(failed, /probe broke/);
  assert.match(failed, /fleet-health-node-mini/);
  state = { ...live, connected: false };
  assert.match(await render(), /last known state/);
});

test('the Fleet summary carries the pill, which opens the health screen', async () => {
  const { FleetSummaryControls } = await import('../fleet/FleetSummaryControls');
  const summary = () =>
    renderToStaticMarkup(
      React.createElement(FleetSummaryControls, {
        counts: { total: 1, busy: 0, ready: 1, issues: 0, disabled: 0 },
        query: '',
        onChangeQuery: () => undefined,
        statusFilter: 'all',
        onChangeStatusFilter: () => undefined,
      }),
    );
  assert.match(summary(), /Gateway \+ 1\/2 Nodes/);
  press('companion-fleet-health-pill');
  assert.deepEqual(visited, ['/fleet-health']);
  state = { ...live, snapshot: undefined };
  assert.doesNotMatch(summary(), /companion-fleet-health-pill/);
});
