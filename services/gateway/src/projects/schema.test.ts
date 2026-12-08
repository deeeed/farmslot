import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import Ajv2020 from 'ajv/dist/2020.js';

import { FLOW_STEPS } from '@farmslot/protocol';

import { farmslotRoot } from './repo-root.js';

type JsonSchema = {
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  type?: string | string[];
  propertyNames?: { enum?: string[] };
};

async function readProjectSchema(): Promise<JsonSchema> {
  return JSON.parse(
    await readFile(path.join(farmslotRoot(), 'schemas', 'project.schema.json'), 'utf-8'),
  ) as JsonSchema;
}

function hookSchema(schema: JsonSchema, hookName: string): JsonSchema {
  const hook = schema.properties?.hooks?.properties?.[hookName];
  assert.ok(hook, `schemas/project.schema.json should define hooks.${hookName}`);
  return hook;
}

function validateHooksAgainstSchema(schema: JsonSchema, hooks: Record<string, unknown>): string[] {
  const hooksSchema = schema.properties?.hooks;
  const allowedHooks = hooksSchema?.properties ?? {};
  const errors: string[] = [];
  for (const [hookName, hookValue] of Object.entries(hooks)) {
    const hook = allowedHooks[hookName];
    if (!hook) {
      if (hooksSchema?.additionalProperties === false) {
        errors.push(`hooks.${hookName} is not declared by project.schema.json`);
      }
      continue;
    }
    if (hook.type === 'string' && typeof hookValue !== 'string') {
      errors.push(`hooks.${hookName} must be a string command`);
    }
  }
  return errors;
}

test('project schema accepts only string prerequisite hooks', async () => {
  const schema = await readProjectSchema();
  assert.equal(hookSchema(schema, 'prerequisites').type, 'string');
  assert.deepEqual(
    validateHooksAgainstSchema(schema, { prerequisites: 'bash check-paths.sh' }),
    [],
  );
  assert.deepEqual(validateHooksAgainstSchema(schema, { prerequisites: { cmd: 'check' } }), [
    'hooks.prerequisites must be a string command',
  ]);
});

test('project schema restricts monitoring.flows keys to the known flow types', async () => {
  const schema = await readProjectSchema();
  const flows = schema.properties?.monitoring?.properties?.flows;
  assert.ok(flows, 'schemas/project.schema.json should define monitoring.flows');
  // A typo'd flow name would otherwise validate and then silently never match
  // at runtime — the enum makes it a schema error instead. The runtime reads
  // every flow type, so the enum must name each one (qa included).
  assert.deepEqual([...(flows.propertyNames?.enum ?? [])].sort(), Object.keys(FLOW_STEPS).sort());
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = (flowsConfig: Record<string, unknown>) => ({
    name: 'schema-test',
    monitoring: { flows: flowsConfig },
  });
  assert.equal(validate(project({ qa: { total_timeout_min: 240 } })), true);
  assert.equal(validate(project({ quality: { total_timeout_min: 240 } })), false);
});

test('project schema accepts per-flow worker terminal acceptance rules', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = (rules: unknown) => ({
    name: 'schema-test',
    worker_terminal: { flows: { 'fix-bug': { acceptance: rules } } },
  });
  assert.equal(
    validate(project({ require: true, allowWeak: false })),
    true,
    JSON.stringify(validate.errors),
  );
  assert.equal(validate(project({ require: 'yes' })), false);
  assert.equal(validate(project({ require: true, unknown: true })), false);
});

test('project schema declares Recipe v1 hooks as string commands', async () => {
  const schema = await readProjectSchema();
  for (const hookName of ['recipe_action_manifest', 'recipe_doctor', 'recipe_run']) {
    assert.equal(hookSchema(schema, hookName).type, 'string');
  }
  assert.equal(schema.properties?.hooks?.additionalProperties, false);
});

test('project schema rejects invalid Recipe v1 hook shapes', async () => {
  const schema = await readProjectSchema();
  assert.deepEqual(
    validateHooksAgainstSchema(schema, {
      recipe_action_manifest: 'node runner.js manifest',
      recipe_doctor: 'node runner.js doctor --json',
      recipe_run: 'node runner.js --recipe {{recipe_path}} --artifacts-dir {{artifacts_dir}}',
    }),
    [],
  );
  assert.deepEqual(validateHooksAgainstSchema(schema, { recipe_run: { cmd: 'node runner.js' } }), [
    'hooks.recipe_run must be a string command',
  ]);
  assert.deepEqual(validateHooksAgainstSchema(schema, { recipe_unknown: 'node runner.js' }), [
    'hooks.recipe_unknown is not declared by project.schema.json',
  ]);
});

test('project schema restricts the iOS inventory provider to compatible fallback watches', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const resource = {
    type: 'device',
    platform: 'ios',
    label: 'iOS simulator',
    streamable: true,
    controllable: true,
    watch: {
      type: 'process-poll',
      provider: 'ios-simulator-inventory',
      target: '{{simulator}}',
      cmd: "xcrun simctl list devices booted 2>/dev/null | grep -q '{{simulator}}'",
    },
  };
  const project = (candidate: unknown) => ({ name: 'schema-test', resources: { sim: candidate } });

  assert.equal(validate(project(resource)), true, JSON.stringify(validate.errors));
  assert.equal(validate(project({ ...resource, type: 'service' })), false);
  assert.equal(validate(project({ ...resource, platform: 'android' })), false);
  assert.equal(
    validate(project({ ...resource, watch: { ...resource.watch, type: 'port-listen' } })),
    false,
  );
  const { cmd: _cmd, ...watchWithoutCommand } = resource.watch;
  assert.equal(validate(project({ ...resource, watch: watchWithoutCommand })), false);
  assert.equal(validate(project({ ...resource, watch: { ...resource.watch, cmd: '' } })), false);
  assert.equal(validate(project({ ...resource, watch: { ...resource.watch, cmd: '   ' } })), false);
  assert.equal(
    validate(project({ ...resource, watch: { ...resource.watch, target: '   ' } })),
    false,
  );
});

test('project schema accepts an opt-in host-pressure mode and rejects anything else', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const providers = {
    'browser-cdp': {
      label: 'Browser CDP',
      version: '1.0.0',
      share_policy: 'exclusive',
      cost: { class: 'medium', resources: [] },
      actions: {
        acquire: { kind: 'slot-action', action_id: 'browser-start' },
        health: { kind: 'slot-action', action_id: 'browser-health' },
        release: { kind: 'slot-action', action_id: 'browser-stop' },
      },
      release_effects: ['stop browser'],
    },
  };
  const project = (admission: unknown) => ({
    name: 'schema-test',
    runtime_capabilities: { providers, host_pressure_admission: admission },
  });

  for (const mode of ['off', 'refuse', 'queue']) {
    assert.equal(validate(project({ mode })), true, JSON.stringify(validate.errors));
  }
  assert.equal(
    validate({ name: 'schema-test', runtime_capabilities: { providers } }),
    true,
    'the block is optional — absent means off',
  );
  assert.equal(validate(project({ mode: 'enabled' })), false);
  assert.equal(validate(project({})), false, 'mode is required once the block exists');
  assert.equal(validate(project({ mode: 'refuse', cpu_critical_percent: 101 })), false);
  assert.equal(validate(project({ mode: 'refuse', load1_critical_multiplier: 0 })), false);
  assert.equal(validate(project({ mode: 'refuse', unknown_knob: 1 })), false);
});

test('project schema accepts prepare.pinned_profiles and pinned_kind', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = (pinned: unknown, kind: unknown = 'runway') => ({
    name: 'schema-test',
    prepare: {
      default: 'full',
      profiles: {
        full: { phases: ['git', 'deps', 'preflight'], pinned_kind: 'source' },
        runway: { phases: ['git', 'deps', 'preflight'], pinned_kind: kind },
      },
      pinned_profiles: pinned,
    },
  });
  assert.equal(validate(project(['runway', 'full'])), true, JSON.stringify(validate.errors));
  assert.equal(
    validate(project({ ios: ['runway', 'full'], android: ['full'] })),
    true,
    JSON.stringify(validate.errors),
  );
  assert.equal(validate(project([])), false, 'an empty list');
  assert.equal(validate(project('runway')), false, 'a bare name');
  assert.equal(validate(project({ ios: [] })), false, 'an empty platform list');
  assert.equal(validate(project(['runway'], 'cached')), false, 'an unknown kind');
});

test('project schema accepts diff_view test patterns and rejects other shapes', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = (diffView: unknown) => ({ name: 'schema-test', diff_view: diffView });

  assert.equal(
    validate(project({ test_patterns: ['**/test-utils/**'], use_default_test_patterns: false })),
    true,
    JSON.stringify(validate.errors),
  );
  assert.equal(validate(project({})), true, JSON.stringify(validate.errors));
  assert.equal(validate(project({ test_patterns: '**/fixtures/**' })), false);
  assert.equal(validate(project({ test_patterns: [1] })), false);
  assert.equal(validate(project({ use_default_test_patterns: 'no' })), false);
  assert.equal(validate(project({ test_patterns: [], extra: true })), false);
});

test('project schema accepts debrief prompt_file and ask_on_clean and rejects traversal or invalid shapes', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = (debrief: unknown) => ({ name: 'schema-test', debrief });

  assert.equal(
    validate(project({ prompt_file: 'templates/debrief.md', ask_on_clean: true })),
    true,
    JSON.stringify(validate.errors),
  );
  assert.equal(validate(project({ ask_on_clean: false })), true, JSON.stringify(validate.errors));
  assert.equal(validate(project({})), true, JSON.stringify(validate.errors));
  assert.equal(validate(project({ prompt_file: '../escape.md' })), false);
  assert.equal(validate(project({ prompt_file: '/etc/debrief.md' })), false);
  assert.equal(validate(project({ prompt_file: 'templates/debrief.txt' })), false);
  assert.equal(validate(project({ prompt_file: `${'a'.repeat(510)}.md` })), false);
  assert.equal(validate(project({ ask_on_clean: 'true' })), false);
  assert.equal(validate(project({ prompt_file: 'templates/debrief.md', extra: 1 })), false);
});

test('committed farmslot-farm pack validates with observability, recovery and Level-2 debrief', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = JSON.parse(
    await readFile(path.join(farmslotRoot(), 'projects', 'farmslot-farm', 'project.json'), 'utf-8'),
  ) as Record<string, unknown>;

  assert.equal(validate(project), true, JSON.stringify(validate.errors));
  for (const key of ['monitoring', 'auto_recovery', 'evidence_prefilter', 'worker_terminal'])
    assert.equal(typeof project[key], 'object', `farmslot-farm declares ${key}`);
  assert.deepEqual(project.debrief, { prompt_file: 'templates/debrief.md', ask_on_clean: true });
  assert.deepEqual(project.review, {
    enabled: true,
    runner: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    mode: 'cold',
    max_retries: 2,
    review_timeout_min: 60,
  });
});

test('project schema validates optional requires and rejects malformed entries', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = (requires: unknown) => ({ name: 'schema-test', requires });
  assert.equal(
    validate(
      project({
        tools: [{ command: 'mm-harness', minVersion: '1.4.0', install: 'npm i -g mm-harness' }],
        env: [{ name: 'MM_SKILLS_DIR', scope: 'node', detect: ['~/dev/metamask/metamask-skills'] }],
        files: [{ path: 'fixtures/.env', sample: 'fixtures/.env.sample', secret: true }],
      }),
    ),
    true,
    JSON.stringify(validate.errors),
  );
  for (const malformed of [
    { tools: [{ minVersion: '1.0.0' }] },
    { tools: [{ command: 'x', minVersion: 'latest' }] },
    { env: [{ name: 'BAD-NAME' }] },
    { env: [{ name: 'OK', scope: 'everywhere' }] },
    { files: [{ sample: 'a.sample' }] },
    { files: [{ path: 'a', secret: 'yes' }] },
    { tools: 'git' },
    { extra: [] },
  ]) {
    assert.equal(validate(project(malformed)), false, JSON.stringify(malformed));
  }
});

test('adding requires leaves every checked-in project.json validity unchanged', async () => {
  const schema = await readProjectSchema();
  const { requires: _requires, ...withoutRequires } = schema.properties ?? {};
  const current = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const previous = new Ajv2020({ allErrors: true, strict: false }).compile({
    ...schema,
    properties: withoutRequires,
  });
  const root = farmslotRoot();
  for (const file of [
    'packs/example-app/projects/example-app-farm/project.json',
    'packs/metamask-tooling/projects/metamask-harness-farm/project.json',
    'packs/metamask-tooling/projects/metamask-recipe-perps-farm/project.json',
    'packs/siteed-web-farm/projects/siteed-web-farm/project.json',
    'docs/examples/projects/browser-example/project.json',
  ]) {
    const config = JSON.parse(await readFile(path.join(root, file), 'utf-8')) as unknown;
    assert.equal(current(config), previous(config), file);
  }
});

test('project schema accepts optional webhooks.allow_fork_prs boolean and rejects non-booleans', async () => {
  const schema = await readProjectSchema();
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const project = (webhooks: unknown) => ({ name: 'schema-test', webhooks });

  assert.equal(
    validate(project({ github_secret: 'secret', allow_fork_prs: false })),
    true,
    JSON.stringify(validate.errors),
  );
  assert.equal(
    validate(project({ github_secret: 'secret', allow_fork_prs: true })),
    true,
    JSON.stringify(validate.errors),
  );
  assert.equal(validate(project({ github_secret: 'secret', allow_fork_prs: 'true' })), false);
});
