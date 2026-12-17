import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MAX_COPILOT_SOUL_BYTES } from '@farmslot/protocol';

import { buildCopilotBootstrapBrief } from './bootstrap-brief.js';
import { CopilotRuntimeStore } from './session-store.js';
import {
  DEFAULT_COPILOT_SOUL,
  formatCopilotSoulForBootstrap,
  formatCopilotSoulSections,
  LEGACY_DEFAULT_COPILOT_SOUL,
  readCopilotSoul,
  writeCopilotSoul,
} from './soul.js';
import { testCheckout, testController } from './test-helpers.js';

test('readCopilotSoul returns an empty custom layer plus the bundled playbook when no SOUL.md exists', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-soul-default-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);

  const soul = await readCopilotSoul(store);
  assert.equal(soul.path, path.join(home, 'copilot-runtime', 'SOUL.md'));
  assert.equal(soul.isCustom, false);
  assert.equal(soul.content, '');
  assert.equal(soul.defaultContent, DEFAULT_COPILOT_SOUL);
  assert.match(soul.defaultContent, /`visual`/);
  assert.match(soul.defaultContent, /farmslot chat send copilot --queue --message/);
  assert.match(soul.defaultContent, /detached `tmux`/);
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
  assert.equal(reset.content, '');
  assert.equal(reset.defaultContent, DEFAULT_COPILOT_SOUL);

  const afterReset = await readCopilotSoul(store);
  assert.equal(afterReset.isCustom, false);
  assert.equal(afterReset.content, '');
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
  assert.equal(formatCopilotSoulForBootstrap('  \n\t '), '');
});

test('formatCopilotSoulSections always keeps the bundled playbook and appends only a non-empty custom layer', () => {
  const bundled = `## Bundled Co-Pilot Playbook\n${DEFAULT_COPILOT_SOUL.trim()}`;
  assert.deepEqual(formatCopilotSoulSections(undefined), [bundled]);
  assert.deepEqual(formatCopilotSoulSections(' \n '), [bundled]);

  const layered = formatCopilotSoulSections(
    '# Ops\n- Auto-merge green PRs on owned repos. token=ghp_12345678901234567890\n',
  );
  assert.equal(layered.length, 2);
  assert.equal(layered[0], bundled);
  assert.match(layered[1]!, /^## Operator Custom Instructions \(SOUL\.md\)\n/);
  assert.match(layered[1]!, /specialize or override the bundled default/);
  assert.match(layered[1]!, /Auto-merge green PRs on owned repos\./);
  assert.doesNotMatch(layered[1]!, /ghp_/);

  const capped = formatCopilotSoulSections('Y'.repeat(MAX_COPILOT_SOUL_BYTES + 4_000));
  assert.equal(capped[0], bundled);
  assert.match(capped[1]!, /truncated to 16384 bytes/);
  assert.ok(Buffer.byteLength(capped[1]!, 'utf8') <= MAX_COPILOT_SOUL_BYTES + 512);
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
  assert.match(bootstrap, /## Bundled Co-Pilot Playbook\n# Farmslot Co-Pilot Playbook/);
  assert.match(bootstrap, /## Operator Custom Instructions \(SOUL\.md\)/);
  assert.ok(
    bootstrap.indexOf('Lead with slot health.') >
      bootstrap.indexOf('## Operator Custom Instructions (SOUL.md)'),
  );
  // The custom layer is additive: bundled defaults stay in bootstrap.md.
  assert.match(bootstrap, /farmslot chat send copilot --queue/);

  const reset = await controller.setSoul({ reset: true });
  assert.equal(reset.isCustom, false);
  const refreshedBootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.doesNotMatch(refreshedBootstrap, /Lead with slot health\./);
  assert.doesNotMatch(refreshedBootstrap, /## Operator Custom Instructions/);
  assert.match(refreshedBootstrap, /## Bundled Co-Pilot Playbook\n# Farmslot Co-Pilot Playbook/);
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

test('upgraded homes drop an exact leading copy of the legacy default from SOUL.md', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-soul-legacy-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);
  const brief = (soul: string) =>
    buildCopilotBootstrapBrief({
      generatedAt: '2026-12-17T00:00:00.000Z',
      soul,
      runtime: { runner: 'pi', model: 'example/model', safetyTier: 'sandboxed' },
      checkout: { ...testCheckout(''), path: '' },
      savedMemory: '',
    });

  // The old editor saved the full legacy default, then the operator's own lines.
  await store.ensure();
  await writeFile(
    store.soulPath,
    `${LEGACY_DEFAULT_COPILOT_SOUL}\n- Prefer macpro for canaries.\n`,
  );
  const upgraded = await readCopilotSoul(store);
  assert.equal(upgraded.isCustom, true);
  assert.equal(upgraded.content, '- Prefer macpro for canaries.\n');
  const layered = brief(upgraded.content);
  assert.doesNotMatch(layered, /# Farmslot Co-Pilot Soul/);
  assert.equal(layered.split('## Bundled Co-Pilot Playbook').length, 2);
  assert.match(layered, /## Operator Custom Instructions \(SOUL\.md\)[\s\S]*Prefer macpro/);

  // An untouched legacy copy leaves only the bundled playbook.
  await writeFile(store.soulPath, LEGACY_DEFAULT_COPILOT_SOUL.replace(/\n/g, '\r\n'));
  const untouched = await readCopilotSoul(store);
  assert.equal(untouched.isCustom, false);
  assert.doesNotMatch(
    brief(untouched.content),
    /## Operator Custom Instructions|Farmslot Co-Pilot Soul/,
  );

  // An edited legacy copy is the operator's text and stays as written.
  const edited = LEGACY_DEFAULT_COPILOT_SOUL.replace('Be concise', 'Be verbose');
  await writeFile(store.soulPath, edited);
  assert.equal((await readCopilotSoul(store)).content, edited);
});
