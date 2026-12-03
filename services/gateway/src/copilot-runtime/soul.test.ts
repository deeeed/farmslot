import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MAX_COPILOT_SOUL_BYTES } from '@farmslot/protocol';

import { buildCopilotBootstrapBrief } from './bootstrap-brief.js';
import { CopilotRuntimeStore } from './session-store.js';
import {
  DEFAULT_COPILOT_SOUL,
  formatCopilotSoulForBootstrap,
  readCopilotSoul,
  writeCopilotSoul,
} from './soul.js';
import { testController } from './test-helpers.js';

test('readCopilotSoul returns default template when no custom SOUL.md exists', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-soul-default-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);

  const soul = await readCopilotSoul(store);
  assert.equal(soul.path, path.join(home, 'copilot-runtime', 'SOUL.md'));
  assert.equal(soul.isCustom, false);
  assert.equal(soul.content, DEFAULT_COPILOT_SOUL);
  assert.equal(soul.defaultContent, DEFAULT_COPILOT_SOUL);
  assert.match(soul.defaultContent, /`visual`/);
  assert.match(soul.defaultContent, /--fs-\*/);
  assert.equal(soul.updatedAt, undefined);
});

test('writeCopilotSoul writes atomically with 0600 perms, validates size/emptiness, and resets cleanly', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-soul-write-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);

  await assert.rejects(() => writeCopilotSoul(store, { content: '   \n\t  ' }), /cannot be empty/);
  await assert.rejects(
    () => writeCopilotSoul(store, { content: 'A'.repeat(MAX_COPILOT_SOUL_BYTES + 1) }),
    /exceeds maximum size/,
  );

  const saved = await writeCopilotSoul(store, {
    content: '# My Co-Pilot Soul\r\n- Always answer in 3 bullets.\r\n',
  });
  assert.equal(saved.isCustom, true);
  assert.equal(saved.restartRecommended, true);
  assert.equal(saved.content, '# My Co-Pilot Soul\n- Always answer in 3 bullets.\n');
  assert.ok(saved.updatedAt);

  const fileStat = await stat(store.soulPath);
  assert.equal(fileStat.mode & 0o777, 0o600);

  const loaded = await readCopilotSoul(store);
  assert.equal(loaded.isCustom, true);
  assert.equal(loaded.content, saved.content);

  const reset = await writeCopilotSoul(store, { reset: true });
  assert.equal(reset.isCustom, false);
  assert.equal(reset.restartRecommended, true);
  assert.equal(reset.content, DEFAULT_COPILOT_SOUL);

  const afterReset = await readCopilotSoul(store);
  assert.equal(afterReset.isCustom, false);
  assert.equal(afterReset.content, DEFAULT_COPILOT_SOUL);
});

test('formatCopilotSoulForBootstrap redacts secrets and bounds oversized files', () => {
  const withSecret = formatCopilotSoulForBootstrap(
    'Use token=ghp_12345678901234567890 and Bearer topsecretvalue',
  );
  assert.doesNotMatch(withSecret, /ghp_/);
  assert.doesNotMatch(withSecret, /topsecretvalue/);
  assert.match(withSecret, /\[REDACTED\]/);

  const huge = formatCopilotSoulForBootstrap('X'.repeat(MAX_COPILOT_SOUL_BYTES + 2_000));
  assert.ok(Buffer.byteLength(huge, 'utf8') <= MAX_COPILOT_SOUL_BYTES + 64);
  assert.match(huge, /truncated/);
});

test('controller getSoul and setSoul persist SOUL.md and refresh bootstrap.md', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-soul-controller-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);
  const { controller } = testController({
    home,
    checkout: '/operator/farmslot',
    buildBootstrap: async ({ runtime, checkout }) =>
      buildCopilotBootstrapBrief({
        generatedAt: '2026-12-02T00:00:00.000Z',
        soul: (await readCopilotSoul(store)).content,
        runtime,
        checkout,
        savedMemory: '',
      }),
  });

  const initial = await controller.getSoul();
  assert.equal(initial.isCustom, false);

  let authorized = false;
  const updated = await controller.setSoul(
    { content: '# Operator Soul\n- Lead with slot health.\n' },
    () => {
      authorized = true;
    },
  );
  assert.equal(authorized, true);
  assert.equal(updated.isCustom, true);
  assert.equal(updated.restartRecommended, true);

  const bootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.match(bootstrap, /## Co-Pilot Soul \(SOUL\.md\)/);
  assert.match(bootstrap, /Lead with slot health\./);

  const reset = await controller.setSoul({ reset: true });
  assert.equal(reset.isCustom, false);
  const refreshedBootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.doesNotMatch(refreshedBootstrap, /Lead with slot health\./);
  assert.match(refreshedBootstrap, /# Farmslot Co-Pilot Soul/);
});

test('controller setSoul serializes overlapping saves, enforces queued authorization, and reports bootstrapRefreshed accurately', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-soul-race-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);
  let signalFirstEntered!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    signalFirstEntered = resolve;
  });
  let releaseFirst!: () => void;
  let callCount = 0;
  const { controller, native } = testController({
    home,
    checkout: '/operator/farmslot',
    buildBootstrap: async ({ runtime, checkout }) => {
      callCount += 1;
      if (callCount === 1) {
        signalFirstEntered();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      if (callCount === 3) {
        throw new Error('simulated bootstrap render error');
      }
      return buildCopilotBootstrapBrief({
        generatedAt: '2026-12-02T00:00:00.000Z',
        soul: (await readCopilotSoul(store)).content,
        runtime,
        checkout,
        savedMemory: '',
      });
    },
  });

  // Start overlapping saves: second save waits on the barrier, and a revoked third caller cannot write.
  const first = controller.setSoul({ content: '# First Soul\n- Older version.\n' });
  await firstEntered;
  const second = controller.setSoul({ content: '# Second Soul\n- Latest version.\n' });
  let revoked = false;
  const thirdRevoked = controller.setSoul(
    { content: '# Revoked Soul\n- Should not write.\n' },
    () => {
      if (revoked) throw new Error('Authorization revoked while queued');
    },
  );
  revoked = true;
  releaseFirst();

  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.bootstrapRefreshed, true);
  assert.equal(secondResult.bootstrapRefreshed, true);
  await assert.rejects(() => thirdRevoked, /Authorization revoked while queued/);

  const soulAfterRace = await readCopilotSoul(store);
  assert.match(soulAfterRace.content, /Latest version\./);
  assert.doesNotMatch(soulAfterRace.content, /Should not write\./);
  const bootstrapAfterRace = await readFile(store.bootstrapPath, 'utf8');
  assert.match(bootstrapAfterRace, /Latest version\./);
  assert.doesNotMatch(bootstrapAfterRace, /Older version\./);

  // Audit records pre-session soul updates too.
  const auditLines = (await readFile(store.auditPath, 'utf8')).trim().split('\n');
  assert.ok(auditLines.some((line) => line.includes('"action":"soul-update"')));

  // If bootstrap refresh throws after SOUL.md is durably written, setSoul succeeds with bootstrapRefreshed: false.
  const fourth = await controller.setSoul({
    content: '# Fourth Soul\n- Durable even on brief error.\n',
  });
  assert.equal(fourth.isCustom, true);
  assert.equal(fourth.bootstrapRefreshed, false);
  assert.match((await readCopilotSoul(store)).content, /Durable even on brief error\./);

  // Co-Pilot start injects scoped FARMSLOT_HOME and FARMSLOT_URL into native ensure only.
  await controller.start();
  assert.equal(native.requests.length, 1);
  assert.ok(native.requests[0]?.environment?.FARMSLOT_HOME);
  assert.match(native.requests[0]?.environment?.FARMSLOT_URL ?? '', /^ws:\/\//);
});
