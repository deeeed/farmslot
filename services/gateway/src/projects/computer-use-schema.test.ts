import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import Ajv2020 from 'ajv/dist/2020.js';

import { parseProjectComputerUse } from '@farmslot/protocol';

import { farmslotRoot } from './repo-root.js';

type Schema = { $defs: Record<string, object>; properties: Record<string, object> };

async function readSchema(name: string): Promise<Schema> {
  const file = path.join(farmslotRoot(), 'schemas', `${name}.schema.json`);
  return JSON.parse(await readFile(file, 'utf8')) as Schema;
}

const app = {
  allowed_apps: [{ bundle_id: 'com.example.app' }],
  allowed_tools: ['launch_app', 'click', 'press_key'],
  desktop: { display: false },
  expires_after: '15m',
  idle_timeout: '2m',
  preconditions: { audio_input: true },
};

test('the project schema and the parser agree on what a computer_use profile is', async () => {
  const { $defs, properties } = await readSchema('project');
  const accepts = new Ajv2020({ strict: false }).compile({ $defs, ...properties.computer_use });
  const parses = (value: unknown) => {
    try {
      parseProjectComputerUse(value, 'computer_use');
      return true;
    } catch {
      return false;
    }
  };
  for (const [value, expected] of [
    [{ app }, true],
    [{ 'Bad Id': app }, false],
    [{ app: { ...app, locked_input: true } }, false],
    [{ app: { ...app, allowed_tools: ['run_shell'] } }, false],
    [{ app: { ...app, desktop: { display: true } } }, false],
    [{ app: { ...app, allowed_apps: [{ bundle_id: 'a', executable: 'b' }] } }, false],
    [{ app: { ...app, expires_after: '2h' } }, false],
  ] as const) {
    assert.equal(accepts(value), expected, JSON.stringify(value));
    assert.equal(parses(value), expected, JSON.stringify(value));
  }
});

test('the pool schema knows the three computer-use policies', async () => {
  const { $defs, properties } = await readSchema('pool');
  const accepts = new Ajv2020({ strict: false }).compile({ $defs, ...properties.computer_use });
  for (const policy of ['off', 'attended', 'dedicated']) assert.equal(accepts({ policy }), true);
  assert.equal(accepts({ policy: 'on' }), false);
  assert.equal(accepts({}), false);
});
