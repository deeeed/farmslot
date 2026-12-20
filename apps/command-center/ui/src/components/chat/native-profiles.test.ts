import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { nothing } from 'lit';

import {
  Methods,
  type NativeProfileInfo,
  type NativeProfileStatusResult,
} from '@farmslot/protocol';
import type {
  ResourceQuery,
  ResourceQueryError,
  ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import type { NativeProfileSelection } from './native-profiles.js';

type ListState = ResourceQueryState<{ profiles: NativeProfileInfo[] }>;
let listChanged: ((state: ListState) => void) | undefined;
type StatusState = ResourceQueryState<NativeProfileStatusResult>;
let statusChanged: ((state: StatusState) => void) | undefined;
const work: NativeProfileInfo = {
  id: 'work',
  runner: 'claude',
  directory: '/profiles/work',
  accountContextId: 'context',
  state: 'active',
};

// The gateway client opens sockets; the picker's reads go through the resource cache.
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => undefined,
    getResourceNativeOwnerId: () => 'owner',
    subscribeResourceCache: () => () => undefined,
  },
});
mock.module('./native-session-observation.js', {
  namedExports: {
    observeNativeResource: (query: ResourceQuery, changed: (state: ResourceQueryState) => void) => {
      if (query.method === Methods.NATIVE_PROFILE_LIST) listChanged = changed;
      else if (query.method === Methods.NATIVE_PROFILE_STATUS) statusChanged = changed;
      return () => undefined;
    },
  },
});

const { NativeProfiles } = await import('./native-profiles.js');

/** The private state and methods the test drives. */
interface Picker {
  executionNodeId: string;
  manageable: boolean;
  showWhenEmpty: boolean;
  profiles: NativeProfileInfo[];
  selected: string;
  error: string | ResourceQueryError;
  render: InstanceType<typeof NativeProfiles>['render'];
  refresh(): Promise<void>;
  add(): Promise<void>;
  removeProfile(profile: NativeProfileInfo): Promise<void>;
}

// Built from the prototype so no DOM or render cycle is needed.
function picker(overrides: Partial<Picker> = {}) {
  const selections: NativeProfileSelection[] = [];
  const view = Object.create(NativeProfiles.prototype) as Picker;
  Object.defineProperty(view, 'isConnected', { value: true });
  Object.assign(view, {
    requestUpdate: () => undefined,
    dispatchEvent: (event: CustomEvent<NativeProfileSelection>) => {
      selections.push(event.detail);
      return true;
    },
    executionNodeId: 'mini',
    runner: 'claude',
    runnerOnly: false,
    manageable: false,
    showWhenEmpty: false,
    profiles: [],
    selected: '',
    selectedContextId: '',
    name: '',
    directory: '',
    revision: 0,
    listCurrent: false,
    ...overrides,
  });
  return { view, selections };
}

test('the node default account is ready while the profile list is loading or failing', async () => {
  const { view, selections } = picker({ manageable: true });
  await view.refresh();
  listChanged!({ status: 'loading' });
  assert.deepEqual(selections.at(-1), { profile: undefined, ready: true, executionNodeId: 'mini' });
  listChanged!({
    status: 'error',
    error: { code: 'unavailable', message: 'Native observation source unavailable' },
  });
  assert.equal(selections.at(-1)?.ready, true);
  assert.match(JSON.stringify(view.render()), /Native observation source unavailable/);
  // An add in progress keeps the default account unready through stale or failed reads.
  let refuse!: (error: Error) => void;
  Object.assign(view, {
    name: 'work',
    directory: '',
    api: { request: () => new Promise((_resolve, reject) => (refuse = reject)) },
  });
  const adding = view.add();
  listChanged!({ status: 'stale' });
  assert.equal(selections.at(-1)?.ready, false);
  listChanged!({ status: 'error', error: { code: 'unavailable', message: 'Profile list failed' } });
  assert.equal(selections.at(-1)?.ready, false);
  refuse(new Error("This is the node's own login; no profile is needed"));
  await adding;
  assert.equal(selections.at(-1)?.ready, true);
  // Removing the selected profile releases the default only when the removal ends.
  let removed!: () => void;
  Object.assign(view, {
    selected: 'work',
    api: { request: () => new Promise<void>((resolve) => (removed = resolve)) },
  });
  const removing = view.removeProfile(work);
  assert.equal(selections.at(-1)?.ready, false);
  removed();
  await removing;
  assert.equal(selections.at(-1)?.ready, true);
  // An explicitly selected profile never falls back to the default account.
  view.selected = 'work';
  listChanged!({ status: 'loading' });
  assert.deepEqual(selections.at(-1), {
    profile: undefined,
    ready: false,
    executionNodeId: 'mini',
  });
});

test('profile status renders the refresh, blocked reason, and successful read', async () => {
  const { view, selections } = picker();
  view.selected = work.id;
  await view.refresh();
  listChanged!({ status: 'ready', data: { profiles: [work] } });
  for (const [message, title, role, retry] of [
    [
      'Native account profiles are refreshing for updated runner configuration. Retry shortly.',
      'Refreshing runner configuration',
      'status',
      'Check again',
    ],
    [
      'Native account profiles failed to resolve runner configuration: ambiguous pool settings for mini',
      'Runner configuration blocked',
      'alert',
      'Retry after fixing configuration',
    ],
    [
      'Execution node upgrade required for configured runner executables',
      'Runner configuration blocked',
      'alert',
      'Retry after fixing configuration',
    ],
    [
      'Native account profiles failed to sync runner configuration: Node RPC timed out',
      'Could not sync runner configuration',
      'status',
      'Check again',
    ],
  ]) {
    statusChanged!({
      status: 'error',
      error: {
        code: message.startsWith('Execution node')
          ? 'NATIVE_SOURCE_UNAVAILABLE'
          : 'NATIVE_PROFILES_UNAVAILABLE',
        message,
      },
    });
    const markup = JSON.stringify(view.render());
    assert.ok(markup.includes(title));
    assert.ok(markup.includes(message));
    assert.ok(markup.includes(retry));
    assert.ok(markup.includes('"' + role + '"'));
    assert.equal(selections.at(-1)?.ready, false);
  }
  const data: NativeProfileStatusResult = {
    profile: work,
    loginCommand: 'claude auth login',
    account: {
      runner: 'claude',
      installed: true,
      login: 'authenticated',
      mode: 'subscription',
      identityQuality: 'unavailable',
      observedAt: '2026-11-28T00:00:00Z',
    },
  };
  statusChanged!({ status: 'ready', data });
  const currentMarkup = JSON.stringify(view.render());
  assert.match(currentMarkup, /authenticated · subscription/);
  assert.match(currentMarkup, /Use this command on the selected node to sign in/);
  assert.equal(selections.at(-1)?.ready, true);
  for (const status of ['stale', 'ready'] as const) {
    listChanged!({ status, data: { profiles: [work] } });
    const markup = JSON.stringify(view.render());
    assert.match(markup, /last observed/);
    assert.match(markup, /claude auth login/);
    assert.equal(selections.at(-1)?.ready, false);
  }
  statusChanged!({
    status: 'stale',
    data,
    error: {
      code: 'NATIVE_PROFILES_UNAVAILABLE',
      message:
        'Native account profiles failed to resolve runner configuration: ambiguous pool settings',
    },
  });
  const staleMarkup = JSON.stringify(view.render());
  assert.match(staleMarkup, /authenticated · subscription/);
  assert.match(staleMarkup, /last observed/);
  assert.match(staleMarkup, /native-profile-login-command/);
  assert.match(staleMarkup, /claude auth login/);
  assert.match(staleMarkup, /Wait for a current profile status before signing in/);
  assert.doesNotMatch(staleMarkup, /Use this command on the selected node to sign in/);
  assert.equal(selections.at(-1)?.ready, false);
  statusChanged!({ status: 'ready', data });
  assert.doesNotMatch(JSON.stringify(view.render()), /last observed|native-profile-read-issue/);
  assert.equal(selections.at(-1)?.ready, true);
  listChanged!({
    status: 'ready',
    data: { profiles: [{ ...work, accountContextId: 'replacement' }] },
  });
  assert.doesNotMatch(JSON.stringify(view.render()), /claude auth login/);
  assert.equal(selections.at(-1)?.ready, false);
});

test('progressive disclosure hides empty non-manageable picker while preserving readiness, and gates Add/Remove behind manageable', async () => {
  const { view, selections } = picker();
  await view.refresh();
  listChanged!({ status: 'ready', data: { profiles: [] } });
  // Readiness fires immediately even though the picker renders nothing.
  assert.deepEqual(selections.at(-1), { profile: undefined, ready: true, executionNodeId: 'mini' });
  assert.equal(view.render(), nothing);

  // A list read error while on the default account still keeps the empty non-manageable picker hidden.
  listChanged!({
    status: 'error',
    error: { code: 'unavailable', message: 'Native observation source unavailable' },
  });
  assert.equal(selections.at(-1)?.ready, true);
  assert.equal(view.render(), nothing);

  // Settings opt-in (`showWhenEmpty`) reveals the picker without Add/Remove forms or empty read-feedback.
  listChanged!({ status: 'ready', data: { profiles: [] } });
  view.showWhenEmpty = true;
  const optInMarkup = JSON.stringify(view.render());
  assert.match(optInMarkup, /Account profile/);
  assert.match(optInMarkup, /Manage profiles in Settings/);
  assert.match(optInMarkup, /#config\/mini/);
  assert.doesNotMatch(optInMarkup, /Add another account/);
  assert.doesNotMatch(optInMarkup, /native-profile-remove/);
  assert.doesNotMatch(optInMarkup, /read-feedback/);

  // Unknown/local node links to #config root.
  view.executionNodeId = 'local';
  assert.match(JSON.stringify(view.render()), /"#config"/);
  view.executionNodeId = 'mini';

  // Auto-reveals when a named profile exists even with showWhenEmpty = false.
  view.showWhenEmpty = false;
  listChanged!({ status: 'ready', data: { profiles: [work] } });
  const autoRevealMarkup = JSON.stringify(view.render());
  assert.match(autoRevealMarkup, /Account profile/);
  assert.match(autoRevealMarkup, /Manage profiles in Settings/);
  assert.doesNotMatch(autoRevealMarkup, /Add another account/);
  assert.doesNotMatch(autoRevealMarkup, /native-profile-remove/);
  assert.doesNotMatch(autoRevealMarkup, /read-feedback/);

  // Manageable mode shows Add form and Remove button (when a profile is selected), without the Settings link.
  view.manageable = true;
  view.selected = work.id;
  const manageableMarkup = JSON.stringify(view.render());
  assert.match(manageableMarkup, /Add another account/);
  assert.match(manageableMarkup, /native-profile-remove/);
  assert.doesNotMatch(manageableMarkup, /Manage profiles in Settings/);
  assert.doesNotMatch(manageableMarkup, /read-feedback/);
});
