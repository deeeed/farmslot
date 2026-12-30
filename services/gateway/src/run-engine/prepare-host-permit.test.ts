import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import '../core/hermetic-git.test-support.js';
import '../core/private-pool.test-support.js';

import { poolDirectory } from '../core/config.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'prepare-host-permit-'));
after(() => rmSync(root, { recursive: true, force: true }));
const project = 'host-permit-fixture';
mkdirSync(path.join(root, project));
writeFileSync(
  path.join(root, project, 'project.json'),
  JSON.stringify({
    name: project,
    default_branch: 'main',
    hooks: { post_merge_install: 'install', preflight: 'launch', health_check: 'echo healthy' },
  }),
);
process.env.FARMSLOT_PROJECTS_DIR = root;

// The shared fixture calls mock.module(...) and needs the module-mock test lane.
const { mockPrepareCommand, needsTmuxSandbox, slotPrepare, stackFixture } =
  await import('./stack-base-prepare.test-support.js');
const { acquireHostHeavyPermit } = await import('../methods/slot/host-heavy-gate.js');

const until = async (what: string, ready: () => boolean) => {
  for (const end = Date.now() + 10_000; !ready(); ) {
    if (Date.now() > end) assert.fail(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// Real slot.prepare over real checkouts and pool slots. Only the project's install and launch are
// stubbed: each runs until the test ends it, so the test decides how long a phase takes.
test(
  'a prepare holds its host permit only while it installs or launches, however that ends',
  needsTmuxSandbox,
  async (t) => {
    const running = new Map<string, (exitCode: number) => void>();
    mockPrepareCommand(t, (vars, _log, _command, options) => {
      if (options?.phase !== 'deps' && options?.phase !== 'preflight')
        return Promise.resolve({ stdout: '', stderr: '', exitCode: 0 });
      const phase = `${vars.platform} ${options.phase}`;
      return new Promise((resolve) =>
        running.set(phase, (exitCode) => {
          running.delete(phase);
          resolve({ stdout: '', stderr: '', exitCode });
        }),
      );
    });
    const end = (phase: string, exitCode = 0) => running.get(phase)!(exitCode);
    const slots = await Promise.all(
      ['ios', 'web', 'cli'].map(async (platform, index) => {
        const { slotId } = await stackFixture(t, `permit-${platform}`, 48900 + index);
        const file = path.join(poolDirectory(), `${slotId}.json`);
        const pool = JSON.parse(readFileSync(file, 'utf8'));
        pool.project = project;
        pool.slots[0].platform = platform;
        writeFileSync(file, JSON.stringify(pool));
        return slotId;
      }),
    );
    const start = (slotId: string) => {
      const controller = new AbortController();
      const steps: string[] = [];
      const done = slotPrepare(
        { slotId },
        (event, payload) => {
          if (event === 'slot.prepare.step') steps.push(JSON.stringify(payload));
        },
        controller.signal,
      ).then(
        () => 'prepared',
        (error: Error) => error.message,
      );
      const waits = () => steps.filter((step) => step.includes('"host-permit"'));
      return { steps, waits, done, abort: () => controller.abort() };
    };

    const mobile = start(slots[0]!);
    await until('the mobile install runs', () => running.has('ios deps'));
    const browser = start(slots[1]!);
    const cli = start(slots[2]!);
    await until('the CLI install runs beside it', () => running.has('cli deps'));
    await until('the browser install queues', () => browser.waits().length > 0);
    assert.match(browser.waits()[0]!, /Waiting to run deps .*permit-ios.* running deps, limit 1/);
    assert.equal(running.has('web deps'), false);
    assert.ok(browser.steps.length > 1, 'its Git steps ran while the host was busy');

    end('ios deps');
    await until('the browser install runs', () => running.has('web deps'));
    await until('the mobile launch queues', () => mobile.waits().length > 0);
    assert.match(mobile.waits()[0]!, /Waiting to run preflight .*permit-web.* running deps/);
    assert.equal(running.has('ios preflight'), false);

    end('web deps');
    await until('the mobile launch runs', () => running.has('ios preflight'));
    await until('the browser launch queues', () => browser.waits().at(-1)!.includes('preflight'));
    browser.abort();
    assert.match(await browser.done, /Prepare cancelled/);
    assert.equal(running.has('web preflight'), false);

    end('ios preflight', 1);
    assert.match(await mobile.done, /Preflight failed/);
    const free = AbortSignal.timeout(2_000);
    const release = await acquireHostHeavyPermit({
      vars: { slotId: 'next', machine: os.hostname(), platform: 'ios' },
      phase: 'deps',
      signal: free,
      onStep: (detail) => assert.fail(`a failed launch kept its permit: ${detail}`),
    });
    release();

    end('cli deps');
    await until('the CLI launch runs', () => running.has('cli preflight'));
    end('cli preflight');
    assert.equal(await cli.done, 'prepared');
    assert.deepEqual(cli.waits(), []);
  },
);
