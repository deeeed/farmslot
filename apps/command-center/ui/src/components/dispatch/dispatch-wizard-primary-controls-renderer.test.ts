import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

import { DISPATCH_HELP, renderDispatchHelp } from './dispatch-wizard-help.js';
import type { DispatchWizardPrimaryControlsRenderContext } from './dispatch-wizard-primary-controls-renderer.js';

mock.module('../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('../shared/slot-prepare-options.js', { namedExports: {} });

const { renderDispatchWizardPrimaryControls } =
  await import('./dispatch-wizard-primary-controls-renderer.js');

function makeContext(
  overrides: Partial<DispatchWizardPrimaryControlsRenderContext> = {},
): DispatchWizardPrimaryControlsRenderContext {
  const executionPicker: Pick<ReviewDispatchViewModel, 'selection'> = {
    selection: { runner: 'claude', model: 'claude-sonnet-4-6', effort: null, mode: 'warm' },
  };
  return {
    transport: 'tmux',
    terminalWorkerAvailable: true,
    nativeWorkerAvailable: true,
    nativeCatalogError: '',
    nativeProfileControl: null,
    setTransport: () => undefined,
    ticketId: '',
    matchingProject: false,
    issueType: '',
    autoFlowType: false,
    flowType: 'dev',
    autoProject: '',
    availableProjects: ['farmslot'],
    project: 'farmslot',
    projectApps: [],
    selectedDispatchApp: undefined,
    interstitialContent: null,
    taskTemplateSelector: null,
    executionPicker: executionPicker as ReviewDispatchViewModel,
    executionChanged: () => undefined,
    workflowControls: null,
    skipPrepare: false,
    prepareProfiles: [],
    prepareProfile: '',
    mode: 'interactive',
    devInteractiveProfile: 'lightweight',
    appLabel: (app) => app,
    setTicket: () => undefined,
    submitTicket: () => undefined,
    selectFlowType: () => undefined,
    selectProject: () => undefined,
    setApp: () => undefined,
    setPrepareOptions: () => undefined,
    setDevInteractiveProfile: () => undefined,
    ...overrides,
  };
}

test('dispatch interface control labels tmux as CLI Terminal and native as Farmslot Chat', () => {
  const tmuxHtml = litText(renderDispatchWizardPrimaryControls(makeContext({ transport: 'tmux' })));
  assert.match(tmuxHtml, /id="worker-interface-label"[^>]*>\s*Interface\s*</);
  assert.doesNotMatch(tmuxHtml, /Worker interface/i);
  assert.match(tmuxHtml, /data-transport="tmux"[\s\S]*CLI Terminal/);
  assert.match(tmuxHtml, /data-transport="native"[\s\S]*Farmslot Chat/);
  assert.match(tmuxHtml, /official CLI inside a tmux terminal session/);

  const nativeHtml = litText(
    renderDispatchWizardPrimaryControls(makeContext({ transport: 'native' })),
  );
  assert.match(
    nativeHtml,
    /same official runner with structured messages, tools, and approvals inside Farmslot/,
  );
});

test('dispatch help guide uses Interface, CLI Terminal, and Farmslot Chat terminology', () => {
  assert.equal(DISPATCH_HELP.interface.label, 'Interface');
  assert.match(DISPATCH_HELP.interface.text, /CLI Terminal/);
  assert.match(DISPATCH_HELP.interface.text, /Farmslot Chat/);
  assert.match(DISPATCH_HELP.interface.text, /official harness/);

  const helpHtml = litText(renderDispatchHelp());
  assert.match(helpHtml, /<dt>Interface<\/dt>/);
  assert.doesNotMatch(helpHtml, /<dt>Worker interface<\/dt>/);
});
