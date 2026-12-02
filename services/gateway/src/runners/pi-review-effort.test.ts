import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildInteractiveRefinementRunnerCommand,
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
