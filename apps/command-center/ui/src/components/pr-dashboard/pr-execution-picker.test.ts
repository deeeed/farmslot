import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { PropertyValues } from 'lit';
import { isTemplateResult } from 'lit/directive-helpers.js';

import type { PoolConfig, PRExecutionProfile, PRSlotExecutionProfile } from '@farmslot/protocol';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
Object.defineProperty(globalThis, 'location', {
  configurable: true,
  value: new URL('http://localhost/'),
});
const { PRExecutionPicker, newPRWorkspaceExecution } = await import('./pr-execution-picker.js');

class ExecutionPickerFixture extends PRExecutionPicker {
  openProfile(profile: PRExecutionProfile) {
    const previous = this.value;
    this.value = profile;
    this.willUpdate(new Map([['value', previous]]) as PropertyValues<this>);
  }
}

function profile(count: number): PRSlotExecutionProfile {
  return {
    slotPolicy: { kind: 'exact', slotId: 'slot-1' },
    models: Array.from({ length: count }, (_, index) => ({
      runner: 'claude',
      model: index % 2 ? 'opus' : 'sonnet',
      effort: null,
      mode: 'cold',
      allowedSlots: ['slot-1'],
    })),
  };
}

for (const count of [6, 20]) {
  test(`opening a saved ${count}-alternative execution profile preserves the supported rows`, () => {
    const picker = new ExecutionPickerFixture();
    const value = profile(count);
    picker.openProfile(value);
    assert.deepEqual(picker.validationErrors, []);
    assert.deepEqual(picker.value, value);
    assert.ok(picker.render());
  });
}

test('execution profiles still reject more than twenty alternatives', () => {
  const picker = new ExecutionPickerFixture();
  assert.throws(() => picker.openProfile(profile(21)), /at most 20/);
});

function renderedPicker(value: unknown): ReviewDispatchViewModel | undefined {
  if (value instanceof ReviewDispatchViewModel) return value;
  if (isTemplateResult(value)) return renderedPicker(value.values);
  if (Array.isArray(value)) {
    for (const item of value) {
      const picker = renderedPicker(item);
      if (picker) return picker;
    }
  }
  return undefined;
}

for (const allowFreshChain of [false, true]) {
  test(`fresh chain visibility requires request-host opt-in ${allowFreshChain}`, () => {
    const host = new ExecutionPickerFixture();
    host.review = true;
    host.resource = 'workspace';
    host.allowFreshChain = allowFreshChain;
    host.openProfile(newPRWorkspaceExecution());
    const picker = renderedPicker(host.render());
    assert(picker);
    assert.equal(picker.canStartFreshChain, allowFreshChain);
  });
}

function reviewPool(machine: string, project = 'app-a'): PoolConfig {
  return {
    machine,
    host: 'localhost',
    sshUser: 'operator',
    project,
    platform: 'cli',
    os: 'darwin',
    reviewWorkspaces: { maxConcurrent: 2 },
    slots: [],
  };
}

test('Review machines follow gateway eligibility: host-default pools shown, 0-capacity pools hidden', async () => {
  const host = new ExecutionPickerFixture();
  host.resource = 'workspace';
  host.project = 'app-a';
  host.pools = [
    { ...reviewPool('mac-off'), reviewWorkspaces: { maxConcurrent: 0 } },
    { ...reviewPool('mac-default'), reviewWorkspaces: undefined },
    reviewPool('mac-1'),
  ];
  host.openProfile(newPRWorkspaceExecution());
  const rendered = litText(host.render());
  assert.doesNotMatch(rendered, /pr-review-machine-mac-off/);
  assert.match(rendered, /mac-1 · up to 2 reviews/);
  assert.match(rendered, /mac-default · host default/);
  const { availableReviewMachines } = await import('../dispatch/dispatch-wizard-draft.js');
  assert.deepEqual(
    availableReviewMachines({ pools: host.pools, project: 'app-a', machineFilters: [] }),
    ['mac-1', 'mac-default'],
  );
});

test('hides redundant Review machines checklist when a single review-capable pool is selected', () => {
  const host = new ExecutionPickerFixture();
  host.resource = 'workspace';
  host.project = 'app-a';
  host.pools = [reviewPool('mac-1')];
  host.openProfile({
    ...newPRWorkspaceExecution(),
    workspacePolicy: { kind: 'exact', machine: 'mac-1' },
  });
  const rendered = litText(host.render());
  assert.doesNotMatch(rendered, /<legend>Review machines<\/legend>/);
  assert.doesNotMatch(rendered, /pr-review-machine-mac-1/);
  assert.match(rendered, /Static review runs in an isolated workspace/);
});

test('shows Review machines checklist for multiple review pools or conflicting/empty single-pool selection', () => {
  const multi = new ExecutionPickerFixture();
  multi.resource = 'workspace';
  multi.project = 'app-a';
  multi.pools = [reviewPool('mac-1'), reviewPool('mac-2')];
  multi.openProfile({
    ...newPRWorkspaceExecution(),
    workspacePolicy: { kind: 'exact', machine: 'mac-1' },
  });
  const multiRendered = litText(multi.render());
  assert.match(multiRendered, /<legend>Review machines<\/legend>/);
  assert.match(multiRendered, /pr-review-machine-mac-1/);
  assert.match(multiRendered, /pr-review-machine-mac-2/);

  const conflict = new ExecutionPickerFixture();
  conflict.resource = 'workspace';
  conflict.project = 'app-a';
  conflict.pools = [reviewPool('mac-1')];
  conflict.openProfile({
    ...newPRWorkspaceExecution(),
    workspacePolicy: { kind: 'exact', machine: 'offline-mac' },
  });
  const conflictRendered = litText(conflict.render());
  assert.match(conflictRendered, /<legend>Review machines<\/legend>/);
  assert.match(conflictRendered, /offline-mac is unavailable/);

  const unselected = new ExecutionPickerFixture();
  unselected.resource = 'workspace';
  unselected.project = 'app-a';
  unselected.pools = [reviewPool('mac-1')];
  unselected.openProfile(newPRWorkspaceExecution());
  const unselectedRendered = litText(unselected.render());
  assert.match(unselectedRendered, /<legend>Review machines<\/legend>/);
  assert.match(unselectedRendered, /Select a configured review machine/);
});
