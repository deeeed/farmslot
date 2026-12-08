import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { NativeSessionCatalogResult, SlotStatus } from '@farmslot/protocol';

mock.module('../chat/native-profiles.js', { namedExports: {} });
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceNativeOwnerId: () => 'owner-1',
    subscribeResourceCache: () => () => undefined,
  },
});
mock.module('../shared/resource-query-controller.js', {
  namedExports: {
    ResourceQueryController: class {
      belongsToWorkspace = true;
      state = { status: 'loading', data: undefined };
      setQuery() {}
    },
  },
});

const { ConfigNativeProfilesSection, resolveConfigMachineProfileTarget } =
  await import('./config-native-profiles-section.js');

function slot(
  slotId: string,
  machine: string,
  ssh: 'LOCAL' | 'OK',
): Pick<SlotStatus, 'slot' | 'machine' | 'health'> {
  return {
    slot: slotId,
    machine,
    health: { ssh } as SlotStatus['health'],
  };
}

const catalog: NativeSessionCatalogResult = {
  runners: [
    { runner: 'claude', models: [], modes: ['default'], defaultModel: 'sonnet' },
    { runner: 'codex', models: [], modes: ['default'], defaultModel: 'gpt-5' },
  ],
  contexts: [
    {
      cwd: '/Users/dev',
      label: 'Home directory',
      executionNodeId: 'local',
      supportsProfiles: true,
    },
    {
      cwd: '/srv/mini',
      label: 'mini-1',
      slotId: 'mini-1',
      project: 'app',
      executionNodeId: 'mini',
      supportsProfiles: true,
    },
    {
      cwd: '/srv/legacy',
      label: 'legacy-1',
      slotId: 'legacy-1',
      project: 'app',
      executionNodeId: 'legacy',
      supportsProfiles: false,
    },
  ],
};

test('resolveConfigMachineProfileTarget resolves remote and local profile-capable nodes and returns null when unsupported', () => {
  const slots = [
    slot('local-1', 'workstation', 'LOCAL'),
    slot('mini-1', 'mini', 'OK'),
    slot('legacy-1', 'legacy', 'OK'),
  ];

  // Remote profile-capable node resolves by executionNodeId.
  assert.deepEqual(resolveConfigMachineProfileTarget(catalog, 'mini', slots), {
    executionNodeId: 'mini',
    runners: ['claude', 'codex'],
  });

  // Local gateway machine resolves to executionNodeId 'local'.
  assert.deepEqual(resolveConfigMachineProfileTarget(catalog, 'workstation', slots), {
    executionNodeId: 'local',
    runners: ['claude', 'codex'],
  });

  // Node without supportsProfiles returns null.
  assert.equal(resolveConfigMachineProfileTarget(catalog, 'legacy', slots), null);

  // Unknown machine or missing catalog returns null.
  assert.equal(resolveConfigMachineProfileTarget(catalog, 'missing', slots), null);
  assert.equal(resolveConfigMachineProfileTarget(undefined, 'mini', slots), null);
});

test('config-native-profiles-section renders collapsible runner tabs and manageable native-profiles when supported', () => {
  const slots = [slot('mini-1', 'mini', 'OK'), slot('legacy-1', 'legacy', 'OK')] as SlotStatus[];
  const el = new ConfigNativeProfilesSection();
  el.requestUpdate = () => {};
  Object.defineProperty(el, 'performUpdate', { value: () => {} });
  el.fleetSlots = slots;
  el.machine = 'mini';
  el.connectedCallback();
  (
    el as unknown as { _catalogQuery: { state: { status: string; data: unknown } } }
  )._catalogQuery.state = {
    status: 'ready',
    data: catalog,
  };
  const markup = JSON.stringify(el.render());
  assert.match(markup, /config-native-profiles/);
  assert.match(markup, /Named account profiles/);
  assert.match(markup, /config-native-profiles-runner-claude/);
  assert.match(markup, /config-native-profiles-runner-codex/);
  assert.match(markup, /native-profiles/);

  // Unsupported machine renders nothing.
  el.machine = 'legacy';
  assert.equal(typeof el.render(), 'symbol');
  el.disconnectedCallback();
});
