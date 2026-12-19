import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { ProjectVars } from '../core/config.js';

import { isPrivateNetworkHost, readPrivatePiProviders } from './local-provider-routes.js';
import { makeVars } from './test-fixtures.js';

test('only an address that cannot be public counts as private', () => {
  const hosts = ['127.0.0.1', '192.168.1.9', '100.100.1.2', '[::1]', '[fd00::1]', 'spark1.local'];
  assert.deepEqual(hosts.filter(isPrivateNetworkHost), hosts);
  const open = ['8.8.8.8', '172.32.0.1', '[2001:db8::1]', 'router.example', 'local', ''];
  assert.deepEqual(open.filter(isPrivateNetworkHost), []);
});

test('the node reports private providers from its own Pi configuration and worker environment', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-routes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project: ProjectVars = {
    projectName: 'fixture',
    projectJson: { name: 'fixture' },
    projectConfig: path.join(directory, 'project.json'),
    projectFixturesDir: directory,
    projectTemplatesDir: directory,
    runtimeDir: '.agent',
    artifactDir: '.task',
  };
  const read = async (
    machineEnv: Record<string, string> = {},
    transport: 'tmux' | 'native' = 'tmux',
  ) => {
    const env = { PI_CODING_AGENT_DIR: directory, ...machineEnv };
    const vars = makeVars({ repo: directory, remoteRepo: directory, machineEnv: env });
    return [...(await readPrivatePiProviders(vars, project, { transport }))].sort();
  };
  const models = path.join(directory, 'models.json');
  const hosted = 'https://router.example/v1';
  await writeFile(
    models,
    JSON.stringify({
      providers: {
        omlx: { baseUrl: 'http://127.0.0.1:8000/v1' },
        localsparks: { baseUrl: 'http://192.168.1.67:8888/v1' },
        lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', models: [{ id: 'a', baseUrl: hosted }] },
        litellm: { baseUrl: hosted },
      },
    }),
  );
  assert.deepEqual(await read(), ['localsparks', 'omlx']);
  // The worker extension registers this router over the saved provider of the same name.
  const router = { FARMSLOT_PI_ROUTER_ID: 'localsparks', FARMSLOT_PI_ROUTER_URL: hosted };
  assert.deepEqual(await read(router), ['omlx']);
  // A native run may launch under a named profile whose addresses are not these.
  assert.deepEqual(await read({}, 'native'), []);
  // Pi accepts a byte order mark, comments and trailing commas, and a URL is not a comment.
  await writeFile(
    models,
    `\uFEFF{ // local only
      "providers": { "omlx": { "baseUrl": "http://127.0.0.1:8000/v1", }, },
    }`,
  );
  assert.deepEqual(await read(), ['omlx']);
  await writeFile(models, '{ not json');
  assert.deepEqual(await read(), []);
});
