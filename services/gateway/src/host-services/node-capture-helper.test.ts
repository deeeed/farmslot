import assert from 'node:assert/strict';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { SlotVars } from '../core/config.js';

import { nodeCaptureHelper } from './node-capture-helper.js';

const vars: SlotVars = {
  slotId: 'capture-helper-slot',
  machine: 'capture-helper-unregistered-node',
  host: 'localhost',
  repo: tmpdir(),
  remoteRepo: tmpdir(),
  platform: 'web',
  sshUser: 'fixture',
  osType: 'darwin',
  claudePath: '',
  codexPath: '',
  opencodePath: '',
  cursorPath: '',
  grokPath: '',
  dispatchCmd: '',
  recycleCmd: '',
  session: 'capture-helper-session',
  slotMode: 'dispatch',
  slotEnabled: true,
  sshTarget: 'fixture@capture-helper-unregistered-node',
  projectName: 'capture-helper-project',
  resourceVars: {},
  machineEnv: {},
};

test(
  'a gateway-local slot with no node service uses the gateway capture-helper',
  { timeout: 5_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-capture-helper-')));
    const saved = process.env.CAPTURE_HELPER_PATH;
    t.after(async () => {
      if (saved === undefined) delete process.env.CAPTURE_HELPER_PATH;
      else process.env.CAPTURE_HELPER_PATH = saved;
      await rm(root, { recursive: true, force: true });
    });
    const helper = path.join(root, 'capture-helper');
    await writeFile(helper, '#!/bin/sh\n');
    await chmod(helper, 0o755);
    process.env.CAPTURE_HELPER_PATH = helper;

    // No registered node: asking a node service would wait for one and fail the preparation.
    assert.deepEqual(await nodeCaptureHelper(vars), { captureHelper: helper });
  },
);
