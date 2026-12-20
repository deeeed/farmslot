import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { executionTemplateReference } from '@farmslot/agent-runtime';
import type {
  RuntimeCapabilityLease,
  RuntimeCapabilityProofRequirement,
  RuntimeCapabilityStatusResult,
} from '@farmslot/protocol';

import type { ProjectVars } from '../core/config.js';
import { makeVars } from '../runners/test-fixtures.js';
import { resolveConfiguredExecutionTemplate } from '../tasks/execution-template-catalog.js';

await import('../runtime/mock-pty.test-support.js');
const {
  prepareDeclaredRunCapabilities,
  assertDeclaredCapabilityPreparation,
  prepareRetainedRunCapabilities,
  prepareDispatchRunCapabilities,
} = await import('./declared-capabilities.js');
const { makeRun } = await import('./test-fixtures.js');

function fixture(requirements: RuntimeCapabilityProofRequirement[] = []) {
  const run = makeRun({ id: 'run-a', slotId: 'slot-a', status: 'dispatching' });
  const status: RuntimeCapabilityStatusResult = {
    slotId: 'slot-a',
    project: 'test-project',
    catalog: [],
    leases: [],
    events: [],
    proofPlans: requirements.length
      ? {
          'run-a': {
            version: 1,
            ownerRunId: run.id,
            slotId: run.slotId!,
            createdAt: run.createdAt,
            requirements,
          },
        }
      : {},
  };
  const prepared: RuntimeCapabilityProofRequirement[][] = [];
  const deps = {
    getRun: () => run,
    status: async () => status,
    prepare: async (_runId: string, proofRequirements?: RuntimeCapabilityProofRequirement[]) => {
      prepared.push(proofRequirements!);
      return { ok: true as const };
    },
  };
  return { run, status, prepared, deps };
}

const requirement: RuntimeCapabilityProofRequirement = {
  capabilityId: 'device-client',
  mode: 'mixed',
  reason: 'Authored device proof',
  parameters: { simulator: 'device-a', port: 8081 },
};

test('dispatch of an initialized task keeps its frozen template after a pack edit', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dispatch-template-drift-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const templates = path.join(directory, 'templates');
  await mkdir(path.join(templates, 'worker'), { recursive: true });
  const source = path.join(templates, 'worker/dev.md');
  const original = '---\nplatforms: [cli]\n---\n# Original task\n- [ ] Keep this work\n';
  await writeFile(source, original);
  const project: ProjectVars = {
    projectName: 'drift-fixture',
    projectConfig: path.join(directory, 'project.json'),
    projectFixturesDir: path.join(directory, 'fixtures'),
    projectTemplatesDir: templates,
    projectJson: { name: 'drift-fixture', execution_templates: { sources: [] } },
    artifactDir: 'artifacts',
    runtimeDir: '.agent',
  };
  const selected = await resolveConfiguredExecutionTemplate(project, {
    flow: 'dev',
    platform: 'cli',
    runMode: 'autonomous',
  });
  const { run } = fixture();
  run.flowType = 'dev';
  run.executionTemplate = executionTemplateReference(selected.entry);
  run.taskFile = path.join(directory, 'TASK.md');
  run.engineState = { taskInit: { taskFile: run.taskFile, status: 'initialized' } };
  await writeFile(run.taskFile, '# Retained task\n');
  await writeFile(path.join(directory, 'CHECKLIST.md'), original);
  await writeFile(
    source,
    '---\nplatforms: [cli]\nruntime_capabilities: [new-unrelated-provider]\n---\n# Changed source\n',
  );
  const slot = makeVars({ platform: 'cli', slotId: run.slotId!, remoteRepo: directory });
  await prepareDispatchRunCapabilities({ run, project, slot, flow: 'dev', mode: 'autonomous' });
  run.engineState.taskInit = { taskFile: run.taskFile, status: 'pending' };
  await assert.rejects(
    prepareDispatchRunCapabilities({ run, project, slot, flow: 'dev', mode: 'autonomous' }),
    /changed after catalog resolution/,
  );
  run.engineState.taskInit = { taskFile: run.taskFile, status: 'initialized' };
  await rm(path.join(directory, 'CHECKLIST.md'));
  await assert.rejects(
    prepareDispatchRunCapabilities({ run, project, slot, flow: 'dev', mode: 'autonomous' }),
    /ENOENT/,
  );
  run.metrics.runner = 'scripted';
  run.scripted = { mode: 'command', commandRef: 'hold' };
  run.completionPolicy = 'artifact-only';
  await prepareDispatchRunCapabilities({ run, project, slot, flow: 'dev', mode: 'autonomous' });
});

test('a run with a Skills override reads its template from that snapshot, not the base checkout', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dispatch-skills-override-'));
  const base = process.env.METAMASK_SKILLS_DIR;
  t.after(async () => {
    if (base === undefined) delete process.env.METAMASK_SKILLS_DIR;
    else process.env.METAMASK_SKILLS_DIR = base;
    await rm(directory, { recursive: true, force: true });
  });
  for (const name of ['base', 'override']) {
    await mkdir(path.join(directory, name, 'dev'), { recursive: true });
    await writeFile(
      path.join(directory, name, 'dev/core.md'),
      `---\nid: dev/core\nflow: dev\nplatforms: [cli]\n---\n# ${name}\n- [ ] Work\n`,
    );
  }
  const project: ProjectVars = {
    projectName: 'skills-fixture',
    projectConfig: path.join(directory, 'project.json'),
    projectFixturesDir: path.join(directory, 'fixtures'),
    projectTemplatesDir: path.join(directory, 'templates'),
    projectJson: {
      name: 'skills-fixture',
      execution_templates: {
        sources: [{ id: 'skills', kind: 'workspace', root: { env: 'METAMASK_SKILLS_DIR' } }],
        defaults: [{ when: { flow: 'dev' }, templateId: 'dev/core' }],
      },
    },
    artifactDir: 'artifacts',
    runtimeDir: '.agent',
  };
  process.env.METAMASK_SKILLS_DIR = path.join(directory, 'override');
  const selected = await resolveConfiguredExecutionTemplate(project, {
    flow: 'dev',
    platform: 'cli',
    runMode: 'autonomous',
  });
  process.env.METAMASK_SKILLS_DIR = path.join(directory, 'base');
  const { run } = fixture();
  run.flowType = 'dev';
  run.executionTemplate = executionTemplateReference(selected.entry);
  run.skillsSourceOverride = {
    mode: 'ref',
    resolvedPath: path.join(directory, 'override'),
    resolvedSha: 'a'.repeat(40),
    dirty: false,
    digest: 'b'.repeat(64),
  };
  const slot = makeVars({ platform: 'cli', slotId: run.slotId!, remoteRepo: directory });
  await prepareDispatchRunCapabilities({ run, project, slot, flow: 'dev', mode: 'autonomous' });
});

test('declared IDs consume frozen inputs and leave unrelated authored requirements unacquired', async () => {
  const requirements = [
    requirement,
    { capabilityId: 'runtime', mode: 'state' as const, reason: 'Authored dependency' },
  ];
  const { deps, prepared } = fixture(requirements);
  assert.deepEqual(await prepareDeclaredRunCapabilities('run-a', ['device-client'], deps), {
    ok: true,
  });
  assert.deepEqual(prepared, [[requirement]]);
  assert.notEqual(prepared[0], requirements);
  prepared[0]![0]!.parameters!.simulator = 'changed-copy';
  assert.equal(requirement.parameters!.simulator, 'device-a');
});

test('missing, invalid, duplicate or foreign authored requirements refuse before acquiring', async () => {
  const invalidMode: RuntimeCapabilityProofRequirement = {
    ...requirement,
    // @ts-expect-error capture is not a resource proof mode.
    mode: 'capture',
  };
  for (const { requirements, reason } of [
    { requirements: [], reason: /authored state\/visual\/mixed proof mode/ },
    { requirements: [invalidMode], reason: /state\/visual\/mixed mode/ },
    { requirements: [requirement, requirement], reason: /Duplicate resource proof requirement/ },
  ]) {
    const { deps, prepared } = fixture(requirements);
    const outcome = await prepareDeclaredRunCapabilities('run-a', ['device-client'], deps);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, reason);
    assert.equal(prepared.length, 0);
  }
  const { deps, status, prepared } = fixture([requirement]);
  status.proofPlans['run-a']!.slotId = 'foreign-slot';
  const foreign = await prepareDeclaredRunCapabilities('run-a', ['device-client'], deps);
  assert.equal(foreign.ok, false);
  if (!foreign.ok) assert.match(foreign.reason, /another run or slot/);
  assert.equal(prepared.length, 0);
});

test('first preparation acquires each declared proof mode without an existing plan', async () => {
  for (const mode of ['state', 'visual', 'mixed'] as const) {
    const declared: RuntimeCapabilityProofRequirement = { ...requirement, mode };
    const { deps, prepared, status } = fixture();
    assert.deepEqual(status.proofPlans, {});
    assert.deepEqual(
      await prepareDeclaredRunCapabilities('run-a', ['device-client'], deps, [declared]),
      { ok: true },
    );
    assert.deepEqual(prepared, [[declared]]);
    assert.notEqual(prepared[0]![0], declared);
  }
});

test('stored retarget inputs remain authoritative over declared defaults', async () => {
  const declared: RuntimeCapabilityProofRequirement = {
    ...requirement,
    parameters: { simulator: 'default-device', port: 9999 },
  };
  const { deps, prepared } = fixture([requirement]);
  assert.deepEqual(
    await prepareDeclaredRunCapabilities('run-a', ['device-client'], deps, [declared]),
    { ok: true },
  );
  assert.deepEqual(prepared, [[requirement]]);
  assert.equal(declared.parameters?.simulator, 'default-device');
});

test('a declared mode conflict refuses before existing acquisition', async () => {
  const { deps, prepared } = fixture([requirement]);
  const outcome = await prepareDeclaredRunCapabilities('run-a', ['device-client'], deps, [
    { ...requirement, mode: 'state' },
  ]);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.reason, /conflicts with its stored mixed proof mode/);
  assert.deepEqual(prepared, []);
});

test('automatic preparation preserves a held target and refuses a changed frozen payload', async () => {
  const { run, deps, status, prepared } = fixture([requirement]);
  const lease: RuntimeCapabilityLease = {
    id: 'lease-a',
    slotId: run.slotId!,
    project: run.project,
    capabilityId: requirement.capabilityId,
    owner: { runId: run.id },
    state: 'acquired',
    referenceCount: 1,
    parameters: { port: 8081, simulator: 'device-a' },
    health: { state: 'healthy' },
    provenance: {
      project: run.project,
      providerId: requirement.capabilityId,
      version: '1',
      digest: 'provider-a',
    },
    dependencyLeaseIds: [],
    updatedAt: run.updatedAt,
  };
  status.leases.push(lease);
  assert.equal((await prepareDeclaredRunCapabilities(run.id, ['device-client'], deps)).ok, true);
  lease.parameters.simulator = 'device-b';
  const changed = await prepareDeclaredRunCapabilities(run.id, ['device-client'], deps);
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.match(changed.reason, /different frozen acquire parameters/);
  assert.equal(prepared.length, 1);
  assert.equal(lease.parameters.simulator, 'device-b');
});

test('pause or generation change during preparation prevents worker delivery', async () => {
  const { run, deps, prepared } = fixture([requirement]);
  const before = await prepareDeclaredRunCapabilities(run.id, ['device-client'], {
    ...deps,
    status: async () => {
      run.engineState = { generation: 1 };
      return deps.status();
    },
  });
  assert.equal(before.ok, false);
  assert.equal(prepared.length, 0);
  const after = await prepareDeclaredRunCapabilities(run.id, ['device-client'], {
    ...deps,
    prepare: async () => {
      run.status = 'paused';
      return { ok: true };
    },
  });
  assert.equal(after.ok, false);
  assert.throws(() => assertDeclaredCapabilityPreparation(after), /superseded/);
});

test('a declaration without resources needs no invented proof mode or acquisition', async () => {
  const { deps, prepared } = fixture();
  assert.deepEqual(
    await prepareDeclaredRunCapabilities('run-a', [], {
      ...deps,
      status: async () => {
        throw new Error('No registry read needed');
      },
    }),
    { ok: true },
  );
  assert.equal(prepared.length, 0);
});

test('retained preparation consumes authored task resources despite a later template edit', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'retained-resource-snapshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { run, deps, prepared } = fixture([
    requirement,
    { capabilityId: 'old-refused-attempt', mode: 'state', reason: 'Earlier attempt' },
  ]);
  run.taskFile = path.join(directory, 'TASK.md');
  await writeFile(run.taskFile, 'Authored task');
  await writeFile(
    path.join(directory, 'CHECKLIST.md'),
    '---\nruntime_capabilities: [device-client]\n---\n- [x] Completed checkpoint\n',
  );
  const source = path.join(directory, 'template.md');
  await writeFile(source, '---\nruntime_capabilities: [device-client]\n---\nOriginal source');
  await writeFile(
    source,
    '---\nruntime_capabilities: [unrelated-provider]\n---\nNew source after pack update',
  );
  await prepareRetainedRunCapabilities(run.id, deps);
  assert.deepEqual(prepared, [[requirement]]);
});

test('resource-free retained and fix preparation skips later template drift', async () => {
  const { run, deps, prepared } = fixture();
  run.executionTemplate = {
    id: 'dev/old-template',
    sourceId: 'source',
    flow: 'dev',
    relativePath: 'removed.md',
    platforms: ['cli'],
    labels: [],
    sha256: 'old-source-sha',
  };
  await prepareRetainedRunCapabilities(run.id, deps);
  assert.equal(prepared.length, 0);
});

test('retained lightweight interactive dev prepares TASK declarations after an operator wait', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'lightweight-resource-snapshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { run, deps, prepared } = fixture([requirement]);
  run.flowType = 'dev';
  run.mode = 'interactive';
  run.devInteractiveProfile = 'lightweight';
  run.taskFile = path.join(directory, 'TASK.md');
  await writeFile(
    run.taskFile,
    '---\nruntime_capabilities: [device-client]\n---\n# Authored lightweight template\n',
  );
  await writeFile(
    path.join(directory, 'CHECKLIST.md'),
    '# Operator plan\n- [ ] Validate the agreed work.\n',
  );
  await prepareRetainedRunCapabilities(run.id, deps);
  assert.deepEqual(prepared, [[requirement]]);
});
