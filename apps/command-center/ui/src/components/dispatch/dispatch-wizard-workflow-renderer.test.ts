import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

mock.module('../shared/choice-picker.js', { namedExports: {} });
mock.module('./dispatch-native-profiles.js', { namedExports: {} });

const { renderDispatchWorkflowControls } = await import('./dispatch-wizard-workflow-renderer.js');

type Context = Parameters<typeof renderDispatchWorkflowControls>[0];

function reviewContext(overrides: Partial<Context> = {}): Context {
  return {
    flowType: 'review-pr',
    project: 'app-a',
    projectConfig: undefined,
    reviewMachine: '',
    workspaceMachine: 'mac-1',
    reviewMachines: ['mac-1'],
    reviewAutoFinish: false,
    reviewPoolsError: '',
    workflowSelectionError: null,
    qaProfileId: '',
    qaInputsText: '',
    domain: '',
    availableDomains: [],
    setReviewMachine: () => {},
    setReviewAutoFinish: () => {},
    setDomain: () => {},
    setQaProfileId: () => {},
    setQaInputsText: () => {},
    ...overrides,
  };
}

test('hides Review machine picker when 0 or 1 review machines exist and none is explicitly chosen', () => {
  for (const reviewMachines of [[], ['mac-1']] as const) {
    const rendered = litText(renderDispatchWorkflowControls(reviewContext({ reviewMachines })));
    assert.doesNotMatch(rendered, /dispatch-review-machine/);
    assert.doesNotMatch(rendered, /Review machine/);
    assert.match(rendered, /dispatch-review-auto-finish/);
    assert.match(rendered, /Reviews run in a temporary workspace/);
  }
});

test('shows Review machine picker when multiple review machines are available', () => {
  const rendered = litText(
    renderDispatchWorkflowControls(reviewContext({ reviewMachines: ['mac-1', 'mac-2'] })),
  );
  assert.match(rendered, /dispatch-review-machine/);
  assert.match(rendered, /Review machine/);
  assert.match(rendered, /mac-1/);
  assert.match(rendered, /mac-2/);
});

test('keeps Review machine picker visible when an explicit reviewMachine is already set', () => {
  const rendered = litText(
    renderDispatchWorkflowControls(
      reviewContext({ reviewMachines: ['mac-1'], reviewMachine: 'mac-2' }),
    ),
  );
  assert.match(rendered, /dispatch-review-machine/);
  assert.match(rendered, /Review machine/);
});
