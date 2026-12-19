import assert from 'node:assert/strict';
import test from 'node:test';

import { Command } from 'commander';

import { GRAPH_VERB_METHODS, GRAPH_VERBS, type GraphVerb, registerGraphCommand } from './graph.js';

function registeredGraphVerbs(): Set<string> {
  const program = new Command();
  program.exitOverride();
  registerGraphCommand(program);
  const graph = program.commands.find((cmd) => cmd.name() === 'graph');
  assert.ok(graph, 'graph command must register');
  return new Set(graph.commands.map((cmd) => cmd.name()));
}

test('every GRAPH_VERB registers as a commander subcommand', () => {
  const names = registeredGraphVerbs();
  for (const verb of GRAPH_VERBS) {
    assert.ok(names.has(verb), `missing graph subcommand: ${verb}`);
  }
});

test('GRAPH_VERB_METHODS maps each verb to a workGraph.* handler method', () => {
  for (const verb of GRAPH_VERBS) {
    const method = GRAPH_VERB_METHODS[verb as GraphVerb];
    assert.match(method, /^workGraph\./, `${verb} must map to workGraph.*`);
  }
  assert.equal(GRAPH_VERB_METHODS.list, 'workGraph.list');
  assert.equal(GRAPH_VERB_METHODS.show, 'workGraph.get');
  assert.equal(GRAPH_VERB_METHODS.create, 'workGraph.create');
  assert.equal(GRAPH_VERB_METHODS['add-node'], 'workGraph.addNode');
  assert.equal(GRAPH_VERB_METHODS['add-edge'], 'workGraph.addEdge');
  assert.equal(GRAPH_VERB_METHODS['remove-node'], 'workGraph.removeNode');
  assert.equal(GRAPH_VERB_METHODS['remove-edge'], 'workGraph.removeEdge');
  assert.equal(GRAPH_VERB_METHODS.activate, 'workGraph.activate');
  assert.equal(GRAPH_VERB_METHODS.pause, 'workGraph.pause');
  assert.equal(GRAPH_VERB_METHODS.retry, 'workGraph.retry');
  assert.equal(GRAPH_VERB_METHODS.tick, 'workGraph.schedulerTick');
  assert.equal(GRAPH_VERB_METHODS['gate-resolve'], 'workGraph.gateResolve');
});

test('graph command help lists the full verb family', async () => {
  const program = new Command();
  program.exitOverride();
  registerGraphCommand(program);
  const graph = program.commands.find((cmd) => cmd.name() === 'graph');
  assert.ok(graph);
  let help = '';
  graph.configureOutput({
    writeOut: (str) => {
      help += str;
    },
    writeErr: (str) => {
      help += str;
    },
  });
  try {
    await graph.parseAsync(['--help'], { from: 'user' });
  } catch {
    // commander exitOverride throws on help
  }
  for (const verb of GRAPH_VERBS) {
    assert.match(help, new RegExp(verb.replace('-', '\\-')), `help missing ${verb}`);
  }
});

test('graph retry requires its reason before any gateway operation', async () => {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {} });
  registerGraphCommand(program);
  await assert.rejects(program.parseAsync(['graph', 'retry', 'graph-1'], { from: 'user' }), {
    code: 'commander.missingMandatoryOptionValue',
  });
});

test('graph attach-run requires its exact head before resolving a gateway', async () => {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {} });
  registerGraphCommand(program);
  await assert.rejects(
    program.parseAsync(['graph', 'attach-run', 'graph-1', 'node-1', 'run-1'], { from: 'user' }),
    {
      code: 'commander.missingMandatoryOptionValue',
    },
  );
  assert.equal(GRAPH_VERB_METHODS['attach-run'], 'workGraph.attachRun');
});

test('graph archive and delete map to the dismiss RPCs and accept --force', () => {
  assert.equal(GRAPH_VERB_METHODS.archive, 'workGraph.archive');
  assert.equal(GRAPH_VERB_METHODS.delete, 'workGraph.delete');
  const program = new Command();
  program.exitOverride();
  registerGraphCommand(program);
  const graph = program.commands.find((cmd) => cmd.name() === 'graph');
  for (const verb of ['archive', 'delete']) {
    const command = graph?.commands.find((cmd) => cmd.name() === verb);
    assert.ok(command, `missing graph ${verb}`);
    assert.deepEqual(
      command.options.map((option) => option.long),
      ['--force'],
    );
    assert.equal(command.registeredArguments[0]?.required, true);
  }
});

test('graph clone maps to workGraph.clone and takes an optional title', () => {
  assert.equal(GRAPH_VERB_METHODS.clone, 'workGraph.clone');
  const program = new Command();
  registerGraphCommand(program);
  const clone = program.commands
    .find((cmd) => cmd.name() === 'graph')
    ?.commands.find((cmd) => cmd.name() === 'clone');
  assert.ok(clone);
  assert.deepEqual(
    clone.options.map((option) => option.long),
    ['--title'],
  );
  assert.equal(clone.registeredArguments[0]?.required, true);
});

test('graph delete requires its graph id before resolving a gateway', async () => {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {} });
  registerGraphCommand(program);
  await assert.rejects(program.parseAsync(['graph', 'delete'], { from: 'user' }), {
    code: 'commander.missingArgument',
  });
});
