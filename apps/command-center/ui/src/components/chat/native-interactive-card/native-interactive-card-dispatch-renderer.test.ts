import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  FleetStatus,
  InteractiveDispatchCard,
  RunCreateParams,
  SlotLifecycle,
  SlotStatus,
} from '@farmslot/protocol';
import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';
import { createReviewDispatchCatalog } from '@farmslot/review-dispatch';

import { litText } from '../../../testing/lit-text.js';

mock.module('../../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('../../shared/sleek-select.js', { namedExports: {} });
mock.module('../client-setting-card.js', { namedExports: {} });

const {
  buildFullDispatchHash,
  buildMachineOptions,
  buildProjectOptions,
  buildSlotOptions,
  evaluateDispatchCardRunCreate,
  NativeInteractiveCardElement,
} = await import('../native-interactive-card.js');

const TEST_CATALOG = createReviewDispatchCatalog();

function makeSlot(
  slot: string,
  machine: string,
  project: string,
  lifecycle: SlotLifecycle,
  extra: Partial<SlotStatus> = {},
): SlotStatus {
  return {
    slot,
    machine,
    platform: 'macos',
    project,
    health: { ssh: 'OK', device: '-', devserver: 'OFF', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: lifecycle === 'busy' ? 'working' : 'idle',
    enabled: lifecycle !== 'disabled',
    dispatchable: lifecycle === 'ready',
    lifecycle,
    phase: lifecycle === 'busy' ? 'working' : lifecycle === 'held' ? 'pr-watch' : null,
    warm: lifecycle === 'ready',
    taskId: lifecycle === 'busy' ? 'TASK-9' : null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...extra,
  };
}

function makeFleet(): FleetStatus {
  return {
    checkedAt: '2026-12-08T08:00:00Z',
    summary: {
      total: 5,
      ready: 2,
      busy: 1,
      held: 1,
      manual: 0,
      disabled: 1,
      blocked: 0,
      warmCount: 2,
    },
    machines: [
      { machine: 'alpha', online: true, headroom: 'green' },
      { machine: 'beta', online: true, headroom: 'yellow' },
      { machine: 'gamma', online: false, headroom: 'red' },
    ],
    slots: [
      makeSlot('alpha-busy-1', 'alpha', 'demo-web', 'busy'),
      makeSlot('alpha-idle-1', 'alpha', 'demo-web', 'ready'),
      makeSlot('beta-held-1', 'beta', 'demo-web', 'held', { currentTicketOrPr: 'PR #42' }),
      makeSlot('beta-disabled-1', 'beta', 'demo-web', 'disabled'),
      makeSlot('alpha-api-1', 'alpha', 'demo-api', 'ready'),
    ],
  };
}

test('fleet-aware project, machine, and slot options show idle/busy/held badges and preserve custom values', () => {
  const fleet = makeFleet();

  const projects = buildProjectOptions('demo-web', fleet, ['demo-api', 'demo-cli']);
  assert.deepEqual(
    projects.map((option) => ({
      value: option.value,
      badge: option.badge,
      badgeTone: option.badgeTone,
    })),
    [
      { value: '', badge: undefined, badgeTone: undefined },
      { value: 'demo-api', badge: '1 idle', badgeTone: 'ok' },
      { value: 'demo-cli', badge: undefined, badgeTone: undefined },
      { value: 'demo-web', badge: '1 idle', badgeTone: 'ok' },
    ],
  );

  // Unknown proposed project is preserved with Custom badge when fleet is loaded.
  const customProjects = buildProjectOptions('unlisted-repo', fleet, ['demo-api']);
  const customProjectOpt = customProjects.find((option) => option.value === 'unlisted-repo');
  assert.equal(customProjectOpt?.badge, 'Custom');

  // While fleet is still loading (null), pre-filled values are preserved with Proposed badge.
  const loadingProjects = buildProjectOptions('pending-project', null, []);
  const pendingOpt = loadingProjects.find((option) => option.value === 'pending-project');
  assert.equal(pendingOpt?.badge, 'Proposed');

  // Machine options put online machines ahead of offline machines and preserve custom proposals.
  const machines = buildMachineOptions('custom-node', 'demo-web', fleet);
  assert.deepEqual(
    machines.map((option) => ({
      value: option.value,
      badge: option.badge,
      badgeTone: option.badgeTone,
    })),
    [
      { value: '', badge: undefined, badgeTone: undefined },
      { value: 'alpha', badge: '1 idle', badgeTone: 'ok' },
      { value: 'beta', badge: 'Busy', badgeTone: 'warn' },
      { value: 'gamma', badge: 'Offline', badgeTone: 'fail' },
      { value: 'custom-node', badge: 'Custom', badgeTone: 'accent' },
    ],
  );

  // Slot options filter by project, sort Idle -> Held -> Busy -> Disabled, and include status badges.
  const slots = buildSlotOptions('custom-slot-9', 'demo-web', '', fleet);
  assert.deepEqual(
    slots.map((option) => ({
      value: option.value,
      badge: option.badge,
      badgeTone: option.badgeTone,
    })),
    [
      { value: '', badge: undefined, badgeTone: undefined },
      { value: 'alpha-idle-1', badge: 'Idle', badgeTone: 'ok' },
      { value: 'beta-held-1', badge: 'Held', badgeTone: 'accent' },
      { value: 'alpha-busy-1', badge: 'Busy', badgeTone: 'warn' },
      { value: 'beta-disabled-1', badge: 'Disabled', badgeTone: 'fail' },
      { value: 'custom-slot-9', badge: 'Custom', badgeTone: 'accent' },
    ],
  );
});

test('dispatch renderer uses fleet-aware sleek-select controls and canonical Open in full Dispatch link', () => {
  const fleet = makeFleet();
  const card: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Run daily QA',
    project: 'demo-web',
    task: 'QA-101',
    flow: 'qa',
    slot: 'alpha-idle-1',
    transport: 'native',
    executionTemplateId: 'validation/daily',
    qaProfileId: 'daily',
    runner: 'codex',
    model: 'gpt-5.4',
    allowDirectDispatch: true,
  };

  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.fleet = fleet;
  el.projects = ['demo-web', 'demo-api'];
  el.modelCatalog = TEST_CATALOG;
  el.discoverModels = false;
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const markup = litText(el.render());
  assert.match(markup, /data-testid="dispatch-card-project"/);
  assert.match(markup, /data-testid="dispatch-card-machine"/);
  assert.match(markup, /data-testid="dispatch-card-slot"/);
  assert.doesNotMatch(markup, /<input[^>]+data-testid="dispatch-card-(project|machine|slot)"/);
  assert.doesNotMatch(markup, /<select\b/i);
  assert.match(markup, /Open in full Dispatch ↗/);
  assert.match(markup, /data-testid="interactive-card-open-dispatch"/);
  assert.match(markup, /data-testid="dispatch-card-transport"/);
  assert.match(markup, /Template: validation\/daily/);
  assert.match(markup, /QA: daily/);

  const qaHash = buildFullDispatchHash({
    flow: 'qa',
    project: 'demo-web',
    task: 'QA-101',
    slot: 'alpha-idle-1',
    machine: 'alpha',
    transport: 'native',
    qaProfileId: 'daily',
  });
  assert.equal(validViewRoute(qaHash), true);
  assert.equal(
    qaHash,
    '#dispatch?flow=qa&project=demo-web&ticket=QA-101&slot=alpha-idle-1&machines=alpha&transport=native&qaProfileId=daily',
  );

  // review-pr uses reviewMachine (never slot) so the prefilled link stays valid.
  const reviewHash = buildFullDispatchHash({
    flow: 'review-pr',
    project: 'demo-web',
    task: 'org/repo#88',
    machine: 'beta',
    slot: 'alpha-idle-1',
    transport: 'tmux',
  });
  assert.equal(validViewRoute(reviewHash), true);
  assert.equal(
    reviewHash,
    '#dispatch?flow=review-pr&project=demo-web&ticket=org%2Frepo%2388&reviewMachine=beta&transport=tmux',
  );
});

test('dispatch card forwards transport, executionTemplateId, and qaProfileId to direct dispatch', async () => {
  const card: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Native QA dispatch',
    project: 'demo-web',
    task: 'QA-202',
    flow: 'qa',
    slot: 'alpha-idle-1',
    transport: 'native',
    executionTemplateId: 'validation/daily',
    qaProfileId: 'daily',
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'medium',
    allowDirectDispatch: true,
  };

  const dispatched: RunCreateParams[] = [];
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.fleet = makeFleet();
  el.modelCatalog = TEST_CATALOG;
  el.discoverModels = false;
  el.onDispatch = async (params) => {
    dispatched.push(params);
    return { runId: 'run-qa-202' };
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  await Reflect.get(el, 'triggerDirectDispatch').call(el, card);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0], {
    flowType: 'qa',
    project: 'demo-web',
    ticketOrPr: 'QA-202',
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'medium',
    transport: 'native',
    executionTemplateId: 'validation/daily',
    qaProfileId: 'daily',
    slotId: 'alpha-idle-1',
  });

  // qaProfileId on a non-QA flow is rejected rather than silently dropped.
  const invalidQaCombo = evaluateDispatchCardRunCreate({
    project: 'demo-web',
    task: 'BUG-5',
    flow: 'fix-bug',
    qaProfileId: 'daily',
  });
  assert.equal(invalidQaCombo.ok, false);
});
