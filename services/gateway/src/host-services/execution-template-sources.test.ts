import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { ProjectExecutionTemplatesConfig } from '@farmslot/protocol';

// A clean install writes source roots into the gateway host's pool.env, not the process env.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'template-sources-pool-env-')));
after(() => rmSync(root, { recursive: true, force: true }));
const pools = path.join(root, 'pool');
const cook = path.join(root, 'cook');
const library = path.join(root, 'library');
const exported = path.join(root, 'exported');
for (const directory of [pools, cook, library, exported]) mkdirSync(directory, { recursive: true });
const writePool = (name: string, env: Record<string, string>) =>
  writeFileSync(
    path.join(pools, `${name}.json`),
    JSON.stringify({ machine: name, host: 'localhost', project: 'farm', slots: [], env }),
  );
writePool('gateway', { COOK_ROOT: cook, LIBRARY_ROOT: library });
for (const name of ['COOK_ROOT', 'LIBRARY_ROOT']) delete process.env[name];
process.env.FARMSLOT_POOL_DIR = pools;

const { resolveConfiguredExecutionTemplateSources } =
  await import('./execution-template-sources.js');
const config: ProjectExecutionTemplatesConfig = {
  sources: [
    { id: 'package:cook', kind: 'package', root: { env: 'COOK_ROOT' } },
    { id: 'team:library', kind: 'package', root: { env: 'LIBRARY_ROOT' } },
  ],
};
const resolve = async (env?: NodeJS.ProcessEnv) => {
  const result = await resolveConfiguredExecutionTemplateSources(config, {
    projectPackRoot: root,
    ...(env ? { env } : {}),
  });
  return {
    roots: Object.fromEntries(result.sources.map((source) => [source.id, source.root])),
    unavailable: result.unavailable,
  };
};

test('gateway-host pool.env resolves configured roots without a process env', async () => {
  assert.deepEqual(await resolve(), {
    roots: { 'package:cook': cook, 'team:library': library },
    unavailable: [],
  });
});

test('an explicit process env or caller env value overrides the pool value', async (t) => {
  process.env.COOK_ROOT = exported;
  t.after(() => delete process.env.COOK_ROOT);
  assert.equal((await resolve()).roots['package:cook'], exported);
  delete process.env.COOK_ROOT;
  assert.equal((await resolve({ COOK_ROOT: exported })).roots['package:cook'], exported);
  // A caller env without the key, such as a skills override env, still sees the pool root.
  assert.equal((await resolve({ UNRELATED: '1' })).roots['team:library'], library);
});

test('gateway-host pools that disagree on a root leave it out', async (t) => {
  writePool('other-local', { COOK_ROOT: exported, LIBRARY_ROOT: library });
  t.after(() => rmSync(path.join(pools, 'other-local.json')));
  assert.deepEqual(await resolve(), {
    roots: { 'team:library': library },
    unavailable: [{ id: 'package:cook', reason: 'missing-environment' }],
  });
});
