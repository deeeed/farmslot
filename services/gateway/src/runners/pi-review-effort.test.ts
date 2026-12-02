import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveDispatchRunnerModelEffort } from '../methods/dispatch/execute.js';

import {
  buildInteractiveRefinementRunnerCommand,
  buildLaunchCommand,
  buildPiLaunch,
  buildRunnerSessionReloadCommand,
  resolveRunnerEffort,
} from './launch-command.js';
import { nodeModelCatalogs } from './model-catalog.js';
import { makeVars } from './test-fixtures.js';

test('an omitted pi effort defaults to high and an explicit level stays selected', () => {
  assert.equal(resolveRunnerEffort('pi', undefined), 'high');
  assert.equal(resolveRunnerEffort('pi', null), 'high');
  assert.equal(resolveRunnerEffort('pi', '  '), 'high');
  assert.equal(resolveRunnerEffort('pi', 'low'), 'low');
  assert.equal(resolveRunnerEffort('pi', 'xhigh'), 'xhigh');
});

test('an omitted pi launch and reload ask for high thinking', () => {
  const review = buildInteractiveRefinementRunnerCommand({
    runner: 'pi',
    repo: '/tmp/review.source',
    promptPath: '/tmp/task/prompt.txt',
    model: 'grok-4.7',
    workspaceTrust: 'untrusted',
  });
  assert.match(review ?? '', /--thinking high/);
  assert.match(review ?? '', /FARMSLOT_THINKING='high'/);
  const explicit = buildInteractiveRefinementRunnerCommand({
    runner: 'pi',
    repo: '/tmp/review.source',
    promptPath: '/tmp/task/prompt.txt',
    model: 'grok-4.7',
    workspaceTrust: 'untrusted',
    effort: 'xhigh',
  });
  assert.match(explicit ?? '', /--thinking xhigh/);
  const worker = buildPiLaunch({ binary: 'pi', repo: '/tmp/repo', model: 'grok-4.7' });
  assert.match(worker, /--thinking high/);
  assert.match(worker, /FARMSLOT_THINKING='high'/);
  const low = buildPiLaunch({ binary: 'pi', repo: '/tmp/repo', model: 'grok-4.7', effort: 'low' });
  assert.match(low, /--thinking low/);
  const vars = makeVars({ piPath: 'pi' });
  const reload = buildRunnerSessionReloadCommand(vars, 'pi', 'grok-4.7', 'session', {});
  assert.match(reload, /--thinking high/);
});

test('non-reasoning Pi models default omitted effort to off while preserving explicit mismatched effort', () => {
  const machine = 'pi-nonreasoning-fixture-node';
  const nonReasoningModel = 'litellm/DeepSeek-V4-Flash-nonreasoning-fixture';
  const reasoningModel = 'litellm/glm-5p3-reasoning-fixture';
  nodeModelCatalogs.record('pi', machine, [nonReasoningModel, reasoningModel], {}, undefined, {
    reasoning: {
      [nonReasoningModel]: false,
      [reasoningModel]: true,
    },
  });

  // Omitted / auto effort on a reasoning:false model cleanly defaults to off.
  assert.equal(resolveRunnerEffort('pi', undefined, nonReasoningModel, machine), 'off');
  assert.equal(resolveRunnerEffort('pi', null, nonReasoningModel, machine), 'off');
  assert.equal(resolveRunnerEffort('pi', '  ', nonReasoningModel, machine), 'off');
  assert.equal(resolveRunnerEffort('pi', undefined, reasoningModel, machine), 'high');

  const workerDefault = buildPiLaunch({
    binary: 'pi',
    repo: '/tmp/repo',
    model: nonReasoningModel,
    machine,
  });
  assert.match(workerDefault, /--thinking off/);
  assert.match(workerDefault, /FARMSLOT_THINKING='off'/);

  const workerAuto = buildPiLaunch({
    binary: 'pi',
    repo: '/tmp/repo',
    model: nonReasoningModel,
    machine,
    effort: 'auto',
  });
  assert.match(workerAuto, /--thinking off/);

  const reviewDefault = buildInteractiveRefinementRunnerCommand({
    runner: 'pi',
    repo: '/tmp/review.source',
    promptPath: '/tmp/task/prompt.txt',
    model: nonReasoningModel,
    workspaceTrust: 'untrusted',
  });
  assert.match(reviewDefault ?? '', /--thinking off/);
  assert.match(reviewDefault ?? '', /FARMSLOT_THINKING='off'/);

  const vars = makeVars({ machine, piPath: 'pi' });
  const reloadDefault = buildRunnerSessionReloadCommand(
    vars,
    'pi',
    nonReasoningModel,
    'session',
    {},
  );
  assert.match(reloadDefault, /--thinking off/);

  // Explicit mismatched effort is preserved so pi-farmslot-providers still fails fast.
  assert.equal(resolveRunnerEffort('pi', 'high', nonReasoningModel, machine), 'high');
  const explicitHigh = buildPiLaunch({
    binary: 'pi',
    repo: '/tmp/repo',
    model: nonReasoningModel,
    machine,
    effort: 'high',
  });
  assert.match(explicitHigh, /--thinking high/);
  assert.match(explicitHigh, /FARMSLOT_THINKING='high'/);
});

test('Pi review effort resolves against the selected execution machine rather than fleet aggregation', () => {
  const sharedModel = 'litellm/split-reasoning-model-fixture';
  const nonReasoningMachine = 'pi-split-nonreasoning-node';
  const reasoningMachine = 'pi-split-reasoning-node';
  nodeModelCatalogs.record('pi', nonReasoningMachine, [sharedModel], {}, undefined, {
    reasoning: { [sharedModel]: false },
  });
  nodeModelCatalogs.record('pi', reasoningMachine, [sharedModel], {}, undefined, {
    reasoning: { [sharedModel]: true },
  });

  const nonReasoningReview = buildInteractiveRefinementRunnerCommand({
    runner: 'pi',
    repo: '/tmp/review.source',
    promptPath: '/tmp/task/prompt.txt',
    model: sharedModel,
    machineName: nonReasoningMachine,
    workspaceTrust: 'untrusted',
  });
  assert.match(nonReasoningReview ?? '', /--thinking off/);
  assert.match(nonReasoningReview ?? '', /FARMSLOT_THINKING='off'/);

  const reasoningReview = buildInteractiveRefinementRunnerCommand({
    runner: 'pi',
    repo: '/tmp/review.source',
    promptPath: '/tmp/task/prompt.txt',
    model: sharedModel,
    machineName: reasoningMachine,
    workspaceTrust: 'untrusted',
  });
  assert.match(reasoningReview ?? '', /--thinking high/);
  assert.match(reasoningReview ?? '', /FARMSLOT_THINKING='high'/);
});

test('dispatch clamps incompatible inherited Pi flow default effort to off while preserving explicit overrides', () => {
  const machine = 'pi-flow-default-fixture-node';
  const nonReasoningModel = 'litellm/DeepSeek-V4-Flash-flow-fixture';
  const reasoningModel = 'litellm/glm-5p3-flow-fixture';
  nodeModelCatalogs.record('pi', machine, [nonReasoningModel, reasoningModel], {}, undefined, {
    reasoning: {
      [nonReasoningModel]: false,
      [reasoningModel]: true,
    },
  });
  const projectJson = {
    defaults: {
      dev: { runner: 'pi', model: reasoningModel, effort: 'high' },
    },
  };

  // Overriding only the model to a reasoning:false Pi model clamps inherited flow default high -> off.
  const inheritedClamped = resolveDispatchRunnerModelEffort({
    paramsModel: nonReasoningModel,
    defaultFlowKey: 'dev',
    projectJson,
    machine,
  });
  assert.equal(inheritedClamped.runner, 'pi');
  assert.equal(inheritedClamped.model, nonReasoningModel);
  assert.equal(inheritedClamped.effort, 'off');

  // Explicit --effort high override stays fail-fast so pi-farmslot-providers rejects it.
  const explicitOverride = resolveDispatchRunnerModelEffort({
    paramsModel: nonReasoningModel,
    paramsEffort: 'high',
    defaultFlowKey: 'dev',
    projectJson,
    machine,
  });
  assert.equal(explicitOverride.effort, 'high');

  // Reasoning Pi model still inherits the flow default high.
  const reasoningInherited = resolveDispatchRunnerModelEffort({
    defaultFlowKey: 'dev',
    projectJson,
    machine,
  });
  assert.equal(reasoningInherited.model, reasoningModel);
  assert.equal(reasoningInherited.effort, 'high');

  // Native transport checks nativeReasoning instead of extension reasoning.
  const transportSplitModel = 'litellm/transport-split-flow-fixture';
  nodeModelCatalogs.record('pi', machine, [transportSplitModel], {}, undefined, {
    reasoning: { [transportSplitModel]: true },
    nativeReasoning: { [transportSplitModel]: false },
  });
  const nativeClamped = resolveDispatchRunnerModelEffort({
    paramsModel: transportSplitModel,
    defaultFlowKey: 'dev',
    projectJson,
    machine,
    transport: 'native',
  });
  assert.equal(nativeClamped.effort, 'off');
  const tmuxKept = resolveDispatchRunnerModelEffort({
    paramsModel: transportSplitModel,
    defaultFlowKey: 'dev',
    projectJson,
    machine,
    transport: 'tmux',
  });
  assert.equal(tmuxKept.effort, 'high');
});

test('omitted Pi effort marks FARMSLOT_THINKING_EXPLICIT=0 while explicit effort stays strict', () => {
  const uncatalogedModel = 'litellm/uncataloged-cold-start-model';
  const omittedWorker = buildPiLaunch({
    binary: 'pi',
    model: uncatalogedModel,
    repo: '/tmp/repo',
    machine: 'pi-cold-start-node',
  });
  assert.match(omittedWorker, /FARMSLOT_THINKING='high'/);
  assert.match(omittedWorker, /FARMSLOT_THINKING_EXPLICIT='0'/);

  const explicitWorker = buildPiLaunch({
    binary: 'pi',
    model: uncatalogedModel,
    repo: '/tmp/repo',
    machine: 'pi-cold-start-node',
    effort: 'high',
  });
  assert.match(explicitWorker, /FARMSLOT_THINKING='high'/);
  assert.doesNotMatch(explicitWorker, /FARMSLOT_THINKING_EXPLICIT/);

  const omittedReview = buildInteractiveRefinementRunnerCommand({
    runner: 'pi',
    repo: '/tmp/review.source',
    promptPath: '/tmp/task/prompt.txt',
    model: uncatalogedModel,
    machineName: 'pi-cold-start-node',
    workspaceTrust: 'untrusted',
  });
  assert.match(omittedReview ?? '', /FARMSLOT_THINKING='high'/);
  assert.match(omittedReview ?? '', /FARMSLOT_THINKING_EXPLICIT='0'/);

  const explicitReview = buildInteractiveRefinementRunnerCommand({
    runner: 'pi',
    repo: '/tmp/review.source',
    promptPath: '/tmp/task/prompt.txt',
    model: uncatalogedModel,
    machineName: 'pi-cold-start-node',
    workspaceTrust: 'untrusted',
    effort: 'high',
  });
  assert.doesNotMatch(explicitReview ?? '', /FARMSLOT_THINKING_EXPLICIT/);

  const vars = makeVars({ machine: 'pi-cold-start-node', piPath: 'pi' });
  const omittedDispatch = buildLaunchCommand(vars, 'pi', uncatalogedModel, 'Do the task', {});
  assert.match(omittedDispatch, /FARMSLOT_THINKING='high'/);
  assert.match(omittedDispatch, /FARMSLOT_THINKING_EXPLICIT='0'/);

  const explicitDispatch = buildLaunchCommand(vars, 'pi', uncatalogedModel, 'Do the task', {
    effort: 'high',
  });
  assert.match(explicitDispatch, /FARMSLOT_THINKING='high'/);
  assert.doesNotMatch(explicitDispatch, /FARMSLOT_THINKING_EXPLICIT/);
});
