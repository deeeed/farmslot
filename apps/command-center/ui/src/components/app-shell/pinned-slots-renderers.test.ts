import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { nothing } from 'lit';

import type {
  CopilotRuntimeSession,
  FeatureFlagsMap,
  NativeSessionInfo,
  RunListRow,
  SlotQueueWait,
} from '@farmslot/protocol';

import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';
import { litBindings, litText } from '../../testing/lit-text.js';
import type {
  PinnedNativeSessionPreference,
  PinnedRunPreference,
} from '../../utils/pinned-slots.js';
import { indexNativeSessions } from '../app-shell-nav-model.js';
import { renderAppShellStyles } from '../app-shell-styles.js';
import { runListStyles } from '../runs/run-list-styles.js';
import { workInventoryTableStyles } from '../shared/work-inventory-table-styles.js';

import type { AppShellHost } from './types.js';

// Like Lit's guard: one cached render per pin, re-rendered only when a dependency changes.
const guardCache = new Map<unknown, { deps: unknown[]; result: unknown }>();
mock.module('lit/directives/guard.js', {
  namedExports: {
    guard: (deps: unknown[], render: () => unknown) => {
      const cached = guardCache.get(deps[0]);
      if (cached && cached.deps.every((dep, index) => Object.is(dep, deps[index]))) {
        return cached.result;
      }
      const result = render();
      guardCache.set(deps[0], { deps, result });
      return result;
    },
  },
});
mock.module('../../gateway-client.js', {
  namedExports: { gateway: { connectionState: 'connected' } },
});

const {
  loadPinnedSidebarExtras,
  pinnedAriaCurrent,
  renderPinnedNativeSessionShortcut,
  renderPinnedSessionCard,
  renderPinnedSlotShortcut,
} = await import('./pinned-slots-renderers.js');
const { resolvePinnedSlotShortcutView, resolvePinnedWorkspacesNav } =
  await import('./pinned-slots-model.js');
const { movePinnedNavKey } = await import('./pinned-slots-reorder.js');

const now = '2026-12-02T00:00:00.000Z';

function nativeSession(id: string, state: NativeSessionInfo['state']): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: `ns-${id}`,
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'node-a',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
}

function pin(id: string): PinnedNativeSessionPreference {
  return { nativeSessionId: id, executionNodeId: 'node-a', createdAt: now, updatedAt: now };
}

const sessions = indexNativeSessions([
  nativeSession('sess-selected', 'running'),
  { ...nativeSession('sess-waiting', 'waiting'), pendingRequestSince: now },
]);
const host = {
  pinnedNativeSessionsByKey: sessions,
  pinnedCopilotSession: null,
  route: 'native' as const,
  nativeSessionParam: 'sess-selected',
  nativeNodeParam: 'node-a',
  requestUpdate: () => undefined,
};

test('selected pinned workspace carries aria-current and the shared selection class; attention stays a status dot', () => {
  const selected = litText(renderPinnedNativeSessionShortcut(host, pin('sess-selected')));
  assert.match(selected, /class="fa-active-run active"/);
  assert.match(selected, /aria-current=page/);

  const waiting = litText(renderPinnedNativeSessionShortcut(host, pin('sess-waiting')));
  assert.match(waiting, /class="fa-active-run "/);
  assert.doesNotMatch(waiting, /aria-current=(page|true)/);
  assert.doesNotMatch(waiting, /needs-attention/);
  // Attention is the status dot and label in the meta row, never a border on the card.
  assert.match(waiting, /fa-active-run-worker-dot"><\/span>waiting/);
});

test('sidebar pins and Runs rows share one selection style that never uses status colors', () => {
  assert.match(selectedItemDeclarations, /box-shadow: inset 4px 0 0/);
  assert.doesNotMatch(selectedItemDeclarations, new RegExp(colors.statusWarn));
  const compact = (text: string) => text.replace(/\s+/g, ' ');
  const declarations = compact(selectedItemDeclarations).trim();
  const shellCss = compact(litText(renderAppShellStyles(true, 240)));
  assert.ok(shellCss.includes(declarations), 'sidebar .fa-active-run.active uses shared selection');
  assert.doesNotMatch(shellCss, /\.fa-active-run\.needs-attention/);
  // Runs rows are work-inventory rows: one rule, and the eval bar never covers selection.
  assert.ok(compact(workInventoryTableStyles.cssText).includes(declarations), 'inventory rows');
  assert.doesNotMatch(runListStyles.cssText, /\.run-card\.selected/);
  assert.match(runListStyles.cssText, /\.run-card\.eval-run:not\(\.selected\)/);
});

test('aria-current is page only when the pin links to the open route', () => {
  assert.equal(pinnedAriaCurrent(false, '#slot/a', 'slot'), nothing);
  assert.equal(pinnedAriaCurrent(true, '#slot/a', 'slot'), 'page');
  assert.equal(pinnedAriaCurrent(true, '#native?sessionId=s1', 'native'), 'page');
  // `#chat` is an alias of the native route.
  assert.equal(pinnedAriaCurrent(true, '#chat?sessionId=s1', 'native'), 'page');
  // Slot highlighted because its run detail is open: current item, not current page.
  assert.equal(pinnedAriaCurrent(true, '#slot/a', 'run'), 'true');
});

function run(overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    flowType: 'review-pr',
    status: 'done',
    project: 'farmslot',
    ticketOrPr: 'PR-1',
    slotId: null,
    branch: 'main',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 0 },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function slotHost(route: 'run' | 'terminal', runs: RunListRow[]) {
  return {
    ...host,
    fleetSlots: [],
    runs,
    tmuxWorkers: [],
    route,
    slotParam: '',
    runParam: route === 'run' ? 'run-1' : '',
    terminalRunParam: route === 'terminal' ? 'run-1' : '',
  };
}

test('a guarded pin updates aria-current when the route changes but the pin data does not', () => {
  const runPin: PinnedRunPreference = { runId: 'run-1', createdAt: now, updatedAt: now };
  const runs = [run()];
  const render = (route: 'run' | 'terminal') =>
    litText(renderPinnedSlotShortcut(slotHost(route, runs), runPin));
  assert.match(render('run'), /aria-current=page/);
  // Same pin, same href, still selected: the run's terminal is open, so it is the current item.
  assert.match(render('terminal'), /aria-current=true/);
  assert.match(render('run'), /aria-current=page/);
});

test('a pinned run with an open decision says it needs attention next to its status', () => {
  const runPin: PinnedRunPreference = { runId: 'run-1', createdAt: now, updatedAt: now };
  const pending = run({
    decisions: [
      {
        id: 'dec-1',
        type: 'retrospective',
        title: 'Retrospective',
        description: 'Review the run',
        actions: [],
        createdAt: now,
      },
    ],
  });
  const text = litText(renderPinnedSlotShortcut(slotHost('run', [pending]), runPin));
  assert.match(text, /fa-active-run-worker-dot"><\/span>done · needs attention/);
  assert.match(text, /title=Run status: done · needs attention/);
});

const FLAGS: FeatureFlagsMap = {
  copilot: true,
  copilotOverlay: true,
  devices: true,
  drops: true,
  alphaFeatures: true,
};

function copilotRuntime(
  status: CopilotRuntimeSession['status'] = 'running',
  terminalReason?: string,
): CopilotRuntimeSession {
  return {
    runtimeId: 'gateway-copilot',
    status,
    nativeSession: { sessionId: 'sess-copilot-new', executionNodeId: 'node-a' },
    previousSessionId: 'sess-copilot-old',
    runner: 'pi',
    model: 'example/model',
    effort: 'high',
    autostart: true,
    safetyTier: 'sandboxed',
    checkout: {
      path: '/dev/farmslot',
      branch: 'main',
      head: 'abc',
      dirtyFileCount: 0,
      dirtyPaths: [],
    },
    workload: {
      severity: 'normal',
      totals: {
        implementation: 0,
        review: 0,
        reviewRework: 0,
        ciFix: 0,
        fullQa: 0,
        recipe: 0,
        prepare: 0,
        devServer: 0,
        copilot: 1,
        total: 1,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: { id: 'del-1', state: 'idle', requestedAt: now },
    updatedAt: now,
    dangerousLaunch: {
      fingerprint: 'fp-1',
      typedPhrase: 'RUN DANGEROUS COPILOT',
      warning: 'Dangerous mode grants unrestricted tool execution.',
      checkout: '/dev/farmslot',
      branch: 'main',
      head: 'abc',
      dirtyFileCount: 0,
      runner: 'pi',
      model: 'example/model',
      safetyTier: 'dangerous',
    },
    ...(terminalReason ? { terminalReason } : {}),
  };
}

function navHost(
  route: 'copilot' | 'fleet',
  copilot: CopilotRuntimeSession | null,
  copilotNeedsAttention = false,
) {
  return {
    pinnedSlots: [
      // Pin of the session the latest rollover replaced.
      pin('sess-copilot-old'),
      // Pin of the live Co-Pilot session.
      pin('sess-copilot-new'),
      // A standalone chat whose saved label happens to be Co-Pilot.
      { ...pin('sess-named-copilot'), label: 'Co-Pilot' },
      pin('sess-waiting'),
    ],
    pinnedCopilotSession: copilot,
    copilotSidebarPinIndex: 0 as number | null,
    globalFilters: { projects: [], machines: [] },
    fleetSlots: [],
    runs: [],
    featureFlags: FLAGS,
    shownWorkspaceAccess: 'farm' as const,
    connection: 'connected' as const,
    copilotNeedsAttention,
    route,
    nativeSessionParam: '',
  };
}

const pinIds = (nav: { pins: readonly object[] }) =>
  nav.pins.map((entry) => ('nativeSessionId' in entry ? entry.nativeSessionId : ''));

test('Co-Pilot is pinned #1 and its own saved pins render only through the shortcut', () => {
  const nav = resolvePinnedWorkspacesNav(navHost('fleet', copilotRuntime()));
  assert.ok(nav.copilot, 'Co-Pilot shortcut present');
  assert.deepEqual(pinIds(nav), ['sess-named-copilot', 'sess-waiting']);
  assert.equal(nav.countLabel, '3');
  assert.equal(nav.emptyLabel, null);
  assert.equal(nav.copilot.summary, 'pi · example/model · high');
  assert.equal(nav.copilot.href, '#copilot');

  // Flag off or non-farm workspace: no shortcut, so every saved pin stays visible and unpinnable.
  for (const hidden of [
    { ...navHost('fleet', copilotRuntime()), featureFlags: { ...FLAGS, copilot: false } },
    { ...navHost('fleet', copilotRuntime()), shownWorkspaceAccess: 'native' as const },
  ]) {
    const off = resolvePinnedWorkspacesNav(hidden);
    assert.equal(off.copilot, null);
    assert.deepEqual(pinIds(off), [
      'sess-copilot-old',
      'sess-copilot-new',
      'sess-named-copilot',
      'sess-waiting',
    ]);
    assert.equal(off.countLabel, '4');
  }
});

test('Co-Pilot shortcut status: attention for failed runtimes or a waiting conversation, pending vs offline reads', () => {
  const running = resolvePinnedWorkspacesNav(navHost('fleet', copilotRuntime())).copilot!;
  assert.equal(running.statusLabel, 'running');
  assert.equal(running.needsAttention, false);

  // Waiting on an approval, a question, or an unanswered card (from the conversation observer).
  const waiting = resolvePinnedWorkspacesNav(navHost('fleet', copilotRuntime(), true)).copilot!;
  assert.equal(waiting.statusLabel, 'running · needs attention');
  assert.equal(waiting.statusColor, '#ffcc00');

  const host = navHost('fleet', null);
  assert.equal(resolvePinnedWorkspacesNav(host, true).copilot!.statusLabel, 'checking');
  assert.equal(resolvePinnedWorkspacesNav(host).copilot!.statusLabel, 'unavailable');
  // A pending first read while the gateway connects is checking, not offline.
  assert.equal(
    resolvePinnedWorkspacesNav({ ...host, connection: 'connecting' }, true).copilot!.statusLabel,
    'checking',
  );
  assert.equal(
    resolvePinnedWorkspacesNav({ ...host, connection: 'disconnected' }).copilot!.statusLabel,
    'offline',
  );
});

test('Co-Pilot shortcut links to #copilot with aria-current=page only on the full-pane route', () => {
  const active = resolvePinnedWorkspacesNav(navHost('copilot', copilotRuntime())).copilot!;
  const activeText = litText(renderPinnedSessionCard(active, 'copilot', null, 'copilot'));
  assert.match(activeText, /href=#copilot/);
  assert.match(activeText, /data-pinned-native-session=copilot/);
  assert.match(activeText, /aria-current=page/);
  assert.match(activeText, /class="fa-active-run active"/);
  assert.match(activeText, /fa-active-run-worker-dot"><\/span>running/);

  const idle = resolvePinnedWorkspacesNav(navHost('fleet', copilotRuntime())).copilot!;
  assert.doesNotMatch(
    litText(renderPinnedSessionCard(idle, 'fleet', null, 'copilot')),
    /aria-current=(page|true)/,
  );

  const failed = resolvePinnedWorkspacesNav(
    navHost('fleet', copilotRuntime('failed', 'provider offline')),
  ).copilot!;
  const failedText = litText(renderPinnedSessionCard(failed, 'fleet', null, 'copilot'));
  assert.match(failedText, /fa-active-run-worker-dot"><\/span>failed · needs attention/);
  assert.match(failedText, /provider offline/);
  // Without an unpin target the card offers no unpin button.
  assert.doesNotMatch(failedText, /fa-active-run-unpin/);
  // The sidebar passes the Co-Pilot pin key, which gets the same × as saved pins.
  const closable = litText(renderPinnedSessionCard(idle, 'fleet', 'copilot', 'copilot'));
  assert.match(closable, /class="fa-active-run-unpin"/);
  assert.match(closable, /aria-label="?Unpin Co-Pilot/);
  assert.match(closable, /draggable="?false/);
});

test('Co-Pilot sits at its saved position among visible pins and leaves the rail when unpinned', () => {
  const ordered = (index: number | null) =>
    resolvePinnedWorkspacesNav({
      ...navHost('fleet', copilotRuntime()),
      copilotSidebarPinIndex: index,
    });
  const keysOf = (nav: ReturnType<typeof ordered>) => nav.items.map((item) => item.key);
  const named = 'native:node-a:sess-named-copilot:';
  const waiting = 'native:node-a:sess-waiting:';
  assert.deepEqual(keysOf(ordered(0)), ['copilot', named, waiting]);
  // Index counts stored pins, including Co-Pilot's own native pins the shortcut hides.
  assert.deepEqual(keysOf(ordered(3)), [named, 'copilot', waiting]);
  assert.deepEqual(keysOf(ordered(99)), [named, waiting, 'copilot']);

  const unpinned = ordered(null);
  assert.equal(unpinned.copilot, null);
  // Unpinning hides Co-Pilot entirely: its own session pins stay behind the unpinned shortcut.
  assert.deepEqual(keysOf(unpinned), [named, waiting]);
  assert.equal(unpinned.countLabel, '2');
});

test('movePinnedNavKey moves a key before or after a target and ignores no-op drops', () => {
  const keys = ['copilot', 'slot:a', 'run:b', 'native:n:c:'];
  assert.deepEqual(movePinnedNavKey(keys, 'native:n:c:', 'copilot', false), [
    'native:n:c:',
    'copilot',
    'slot:a',
    'run:b',
  ]);
  assert.deepEqual(movePinnedNavKey(keys, 'copilot', 'run:b', true), [
    'slot:a',
    'run:b',
    'copilot',
    'native:n:c:',
  ]);
  assert.equal(movePinnedNavKey(keys, 'slot:a', 'slot:a', true), null);
  assert.equal(movePinnedNavKey(keys, 'slot:a', 'run:b', false), null);
  assert.equal(movePinnedNavKey(keys, 'slot:gone', 'run:b', false), null);
});

test('pinned session shows a child-lane badge with attention and expands to its lanes', async () => {
  const lane = (
    id: string,
    state: NativeSessionInfo['state'],
    extra: Partial<NativeSessionInfo> = {},
  ): NativeSessionInfo => ({
    ...nativeSession(id, state),
    ...extra,
    hierarchy: { parentSessionId: 'sess-lead', parentExecutionNodeId: 'node-a', laneLabel: id },
  });
  let updates = 0;
  const leadHost = {
    ...host,
    pinnedNativeSessionsByKey: indexNativeSessions([
      nativeSession('sess-lead', 'running'),
      lane('lane-wait', 'waiting', { pendingRequestSince: now }),
      lane('lane-run', 'running'),
    ]),
    requestUpdate: () => {
      updates += 1;
    },
  };
  // Lane badges arrive with the lazily loaded sidebar extras, which re-render the shell.
  assert.doesNotMatch(
    litText(renderPinnedNativeSessionShortcut(leadHost, pin('sess-lead'))),
    /pinned-child-lanes-toggle/,
  );
  await loadPinnedSidebarExtras(leadHost);
  assert.equal(updates, 1);
  const collapsed = renderPinnedNativeSessionShortcut(leadHost, pin('sess-lead'));
  const collapsedText = litText(collapsed);
  assert.match(collapsedText, /data-testid="pinned-child-lanes-toggle"/);
  assert.match(collapsedText, /aria-expanded=false/);
  assert.match(collapsedText, /▸\s+2\/2 · 1!/);
  assert.doesNotMatch(collapsedText, /data-pinned-lane=/);

  const toggle = litBindings(collapsed, /@click/).find((binding) =>
    String(binding).includes('toggle(key)'),
  );
  assert.equal(typeof toggle, 'function');
  (toggle as (event: Event) => void)({ preventDefault() {}, stopPropagation() {} } as Event);
  assert.equal(updates, 2);
  const expanded = litText(renderPinnedNativeSessionShortcut(leadHost, pin('sess-lead')));
  assert.match(expanded, /aria-expanded=true/);
  assert.match(expanded, /data-pinned-lane=node-a\/lane-wait/);
  assert.match(expanded, /href=#native\?sessionId=lane-run&executionNodeId=node-a/);

  // A pin with no child lanes renders no badge, so leaf chats look unchanged.
  assert.doesNotMatch(
    litText(renderPinnedNativeSessionShortcut(host, pin('sess-selected'))),
    /pinned-child-lanes-toggle/,
  );
});

test('a pinned run waiting for a busy slot reads Queued without an attention cue', () => {
  const pinned = (status: RunListRow['status'], queue?: SlotQueueWait) =>
    resolvePinnedSlotShortcutView(
      {
        fleetSlots: [],
        tmuxWorkers: [],
        route: 'fleet',
        slotParam: '',
        terminalRunParam: '',
        runParam: '',
        runs: [
          {
            id: 'run-1',
            familyId: 'family-1',
            lane: 'production',
            flowType: 'dev',
            status,
            project: 'proof',
            ticketOrPr: 'TASK-1',
            slotId: null,
            branch: null,
            taskFile: null,
            createdAt: now,
            updatedAt: now,
            metrics: { nudgeCount: 0, runner: null, model: null },
            steps: [],
            decisions: [
              {
                id: 'd-1',
                type: 'engine_no_suitable_slot',
                title: 'Waiting',
                description: '',
                actions: [],
                createdAt: now,
                payload: {
                  kind: 'slot_picker',
                  project: 'proof',
                  candidates: [],
                  reason: 'no_free_slots',
                  queue,
                },
              },
            ],
          },
        ],
      },
      { runId: 'run-1', createdAt: now, updatedAt: now } as PinnedRunPreference,
    );
  const queued = pinned('slot-finding', { slots: [{ slotId: 'q-1' }], total: 1 });
  assert.equal(queued.workerStatus, 'Queued');
  assert.equal(queued.needsAttention, false);
  const blocked = pinned('blocked');
  assert.equal(blocked.workerStatus, 'blocked · needs attention');
  assert.equal(blocked.needsAttention, true);
});

test('child lanes list attention, running, then idle, with old closed lanes behind their own toggle', async () => {
  const lane = (
    id: string,
    state: NativeSessionInfo['state'],
    extra: Partial<NativeSessionInfo> = {},
  ): NativeSessionInfo => ({
    ...nativeSession(id, state),
    ...extra,
    hierarchy: { parentSessionId: 'sess-order', parentExecutionNodeId: 'node-a', laneLabel: id },
    ...(state === 'closed' ? { closedAt: '2026-01-01T00:00:00.000Z' } : {}),
  });
  const leadHost = {
    ...host,
    // Alphabetical ids run against the wanted order, so the tree's own order cannot pass.
    pinnedNativeSessionsByKey: indexNativeSessions([
      nativeSession('sess-order', 'running'),
      lane('a-closed', 'closed'),
      lane('b-closed', 'closed'),
      lane('c-idle', 'idle'),
      lane('d-run', 'running'),
      lane('e-wait', 'waiting', { pendingRequestSince: now }),
    ]),
  };
  await loadPinnedSidebarExtras(leadHost);
  const render = () => renderPinnedNativeSessionShortcut(leadHost, pin('sess-order'));
  const lanes = () =>
    [
      ...litText(render()).matchAll(/data-pinned-lane=node-a\/([\w-]+)\s+data-lane-status=(\w+)/g),
    ].map(([, id, status]) => `${id}:${status}`);
  const click = (name: string) => {
    const handler = litBindings(render(), /@click/).filter((binding) =>
      String(binding).includes('toggle(key)'),
    )[name === 'archived' ? 1 : 0];
    (handler as (event: Event) => void)({ preventDefault() {}, stopPropagation() {} } as Event);
  };

  assert.match(litText(render()), /▸\s+2\/5 · 1!/);
  assert.match(litText(render()), /5 child lanes: 2 active, 1 idle, 2 closed; 1 need input/);
  click('lanes');
  const open = ['e-wait:attention', 'd-run:running', 'c-idle:idle'];
  assert.deepEqual(lanes(), open);
  assert.match(litText(render()), /\+2 archived/);
  click('archived');
  assert.deepEqual(lanes(), [...open, 'a-closed:closed', 'b-closed:closed']);
  assert.match(litText(render()), /Hide archived/);
  click('archived');
  assert.deepEqual(lanes(), open);
});

test('stale workers show one pill in the section head; errors and unsupported reads a small note', async () => {
  const { renderWorkerFreshness, renderWorkerReadStatus } =
    await import('./pinned-slots-status.js');
  const shell = (status: string, text?: string, error?: { code: string; message: string }) => {
    const value: AppShellHost = Object.create(null);
    return Object.assign(value, {
      pinnedSlots: [{ slotId: 'slot-a', createdAt: now, updatedAt: now }],
      workerQuery: { belongsToWorkspace: true, retry: () => undefined },
      workerObservation: { status, error },
      workerReadDelay: { visible: text ? { kind: 'saved', text } : undefined },
    });
  };
  assert.equal(renderWorkerFreshness(shell('stale')), nothing);
  const stale = shell('stale', 'Saved workers, 4s old.');
  const pill = litText(renderWorkerFreshness(stale));
  assert.match(pill, /data-pinned-workers-freshness="stale"/);
  assert.match(pill, /title=Saved workers, 4s old\.\s+aria-label=Saved workers, 4s old\./);
  assert.match(pill, />stale</);
  // Nothing of it lands between the head and the first card.
  assert.doesNotMatch(litText(renderWorkerReadStatus(stale)), /<p|stale/);

  const failed = litText(
    renderWorkerReadStatus(shell('stale', undefined, { code: 'X', message: 'mini: timed out' })),
  );
  assert.match(failed, /class="fa-active-runs-note"[^>]*data-pinned-workers-error/);
  assert.match(failed, /mini: timed out/);
  assert.match(
    litText(renderWorkerReadStatus(shell('unsupported'))),
    /class="fa-active-runs-note">Worker updates are unavailable/,
  );
});
