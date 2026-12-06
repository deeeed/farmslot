import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { evaluateProjectDirsReadiness, type RequiresProbe } from './pack-requires.js';

test('evaluateProjectDirsReadiness evaluates projects in parallel and deduplicates shared tool probes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'readiness-dedup-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const names = ['alpha', 'beta', 'gamma'];
  for (const name of names) {
    await mkdir(path.join(root, name), { recursive: true });
    await writeFile(
      path.join(root, name, 'project.json'),
      JSON.stringify({
        name,
        requires: {
          tools: [
            { command: 'git', minVersion: '2.0.0' },
            { command: 'node', minVersion: '20.0.0' },
            { command: `${name}-only-tool` },
          ],
        },
      }),
    );
  }

  const calls: string[] = [];
  const probe: RequiresProbe = {
    env: { gateway: {} },
    envSource: 'test',
    homeDir: root,
    exists: () => true,
    toolVersion: async (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      return { status: 'ok', output: `${command} 24.1.0` };
    },
  };

  const report = await evaluateProjectDirsReadiness(
    root,
    names.map((name) => ({ name, dir: path.join(root, name) })),
    probe,
  );

  // Project order strictly preserved.
  assert.deepEqual(
    report.projects.map((p) => p.project),
    ['alpha', 'beta', 'gamma'],
  );
  // 3 projects x 3 tools = 9 declarations, but shared `git` and `node` each run once -> 5 calls.
  assert.equal(calls.length, 5);
  assert.equal(calls.filter((c) => c === 'git --version').length, 1);
  assert.equal(calls.filter((c) => c === 'node --version').length, 1);
});
