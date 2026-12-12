import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MAX_COPILOT_MEMORY_BYTES } from '@farmslot/protocol';

import { buildCopilotBootstrapBrief, buildLiveCopilotBootstrapBrief } from './bootstrap-brief.js';
import {
  appendCopilotMemory,
  detectCopilotMemorySecret,
  formatCopilotMemoryForBootstrap,
  readCopilotMemory,
  writeCopilotMemory,
} from './memory.js';
import { CopilotRuntimeStore } from './session-store.js';
import { testController } from './test-helpers.js';

test('readCopilotMemory defaults to disabled (opt-in) and empty when files are absent', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-memory-default-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);

  const memory = await readCopilotMemory(store);
  assert.equal(memory.path, path.join(home, 'copilot-runtime', 'MEMORY.md'));
  assert.equal(memory.enabled, false);
  assert.equal(memory.content, '');
  assert.equal(memory.byteLength, 0);
  assert.equal(memory.maxBytes, MAX_COPILOT_MEMORY_BYTES);
  assert.equal(memory.updatedAt, undefined);
});

test('writeCopilotMemory persists opt-in flag and bounded 0600 MEMORY.md, allows clearing, and rejects oversized writes', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-memory-write-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);

  await assert.rejects(() => writeCopilotMemory(store, {}), /Provide enabled and\/or content/);
  await assert.rejects(
    () =>
      writeCopilotMemory(store, {
        enabled: true,
        content: 'A'.repeat(MAX_COPILOT_MEMORY_BYTES + 1),
      }),
    /exceeds maximum size of 16384 bytes/,
  );

  // Validation failure must not flip enabled on disk.
  assert.equal((await readCopilotMemory(store)).enabled, false);

  const saved = await writeCopilotMemory(store, {
    enabled: true,
    content: '## Preferences\r\n- Keep summaries under 4 bullets.\r\n',
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.content, '## Preferences\n- Keep summaries under 4 bullets.\n');
  assert.equal(saved.byteLength, Buffer.byteLength(saved.content, 'utf8'));
  assert.equal(saved.maxBytes, MAX_COPILOT_MEMORY_BYTES);
  assert.equal(saved.restartRecommended, true);
  assert.ok(saved.updatedAt);

  const memoryStat = await stat(store.memoryPath);
  const configStat = await stat(store.memoryConfigPath);
  assert.equal(memoryStat.mode & 0o777, 0o600);
  assert.equal(configStat.mode & 0o777, 0o600);

  // Clearing content to empty string succeeds cleanly while preserving enabled state.
  const cleared = await writeCopilotMemory(store, { content: '' });
  assert.equal(cleared.enabled, true);
  assert.equal(cleared.content, '');
  assert.equal(cleared.byteLength, 0);

  // Toggling off preserves existing file and flips config cleanly.
  const disabled = await writeCopilotMemory(store, { enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal((await readCopilotMemory(store)).enabled, false);
});

test('secret guard rejects credentials in set and append without echoing secret values and allows safe prose', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-memory-secrets-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);
  await writeCopilotMemory(store, { enabled: true, content: '## Notes\n- Safe note.\n' });

  const secretSamples = [
    'sk-proj-1234567890abcdef',
    'ghp_1234567890abcdef1234',
    'gho_abcdef1234567890',
    'npm_1234567890abcdef',
    'fs_1234567890abcdef',
    'ATATT3xFfGF01234567890',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA',
    'Bearer supersecretvalue123456',
    'glpat-1234567890abcdefghij',
    'DB_PASSWORD=mysecretpassphrase',
    'postgres://app:Fixture&Pass42@db.example/app',
  ];

  for (const sample of secretSamples) {
    assert.ok(detectCopilotMemorySecret(sample), `expected secret match for sample`);
    await assert.rejects(
      () => writeCopilotMemory(store, { content: `## Notes\n- key: ${sample}\n` }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /detected potential secret/);
        assert.ok(!error.message.includes(sample), 'error message must never echo secret value');
        return true;
      },
    );
    await assert.rejects(
      () => appendCopilotMemory(store, { entry: `Use ${sample}`, section: 'Notes' }),
      /detected potential secret/,
    );
  }

  // Legitimate operator notes mentioning env var names or normal words must pass.
  const safeNotes = [
    'Check GITHUB_TOKEN_DEEEED env var when opening personal PRs.',
    'Prefer task-focused summaries and check disk-space before builds.',
    'Use fs-copilot playbook for incident triage and fs_resume for handoff.',
  ];
  for (const note of safeNotes) {
    assert.equal(detectCopilotMemorySecret(note), null, `unexpected secret match for: ${note}`);
  }
});

test('appendCopilotMemory enforces opt-in, inserts under sections, deduplicates exact entries, and enforces 16384-byte cap', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-memory-append-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);

  // Disabled by default -> append rejected.
  await assert.rejects(
    () => appendCopilotMemory(store, { entry: 'Prefer macpro for canary builds.' }),
    /disabled \(opt-in\)/,
  );

  await writeCopilotMemory(store, { enabled: true });

  const first = await appendCopilotMemory(store, {
    entry: 'Prefer macpro for canary builds.',
    section: 'Preferences',
  });
  assert.equal(first.appended, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.content, '## Preferences\n- Prefer macpro for canary builds.\n');

  const second = await appendCopilotMemory(store, {
    entry: 'Keep mobile replies short.',
    section: 'Fleet',
  });
  assert.equal(
    second.content,
    '## Preferences\n- Prefer macpro for canary builds.\n\n## Fleet\n- Keep mobile replies short.\n',
  );

  // Insert into existing section (case-insensitive) preserves following sections.
  const third = await appendCopilotMemory(store, {
    entry: '- Never auto-merge PRs.',
    section: 'preferences',
  });
  assert.equal(
    third.content,
    '## Preferences\n- Prefer macpro for canary builds.\n- Never auto-merge PRs.\n\n## Fleet\n- Keep mobile replies short.\n',
  );

  // Exact duplicate in section is a no-op.
  const dup = await appendCopilotMemory(store, {
    entry: 'Prefer macpro for canary builds.',
    section: 'Preferences',
  });
  assert.equal(dup.appended, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.content, third.content);

  // Appending without section deduplicates against existing bullets too.
  const dupNoSection = await appendCopilotMemory(store, {
    entry: 'Keep mobile replies short.',
  });
  assert.equal(dupNoSection.appended, false);
  assert.equal(dupNoSection.duplicate, true);

  // Cap rejection tells the agent to curate/prune via copilot.memory.set.
  await writeCopilotMemory(store, {
    content: `## Notes\n- ${'x'.repeat(MAX_COPILOT_MEMORY_BYTES - 20)}\n`,
  });
  await assert.rejects(
    () => appendCopilotMemory(store, { entry: 'This entry pushes past the 16384-byte budget.' }),
    /exceed the 16384-byte MEMORY\.md cap.*copilot\.memory\.set/,
  );
});

test('symlinked MEMORY.md or memory-config.json is rejected on read and write', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-memory-symlink-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);
  await store.ensure();

  const targetFile = path.join(home, 'outside.txt');
  await writeFile(targetFile, 'outside', 'utf8');
  await symlink(targetFile, store.memoryPath);

  await assert.rejects(() => readCopilotMemory(store), /symlinked Co-Pilot memory file/);
  await assert.rejects(
    () => writeCopilotMemory(store, { enabled: true, content: '## Notes\n- Hi\n' }),
    /symlinked Co-Pilot memory file/,
  );
  // Config-only opt-out still succeeds even when MEMORY.md is symlinked or unreadable.
  const optedOut = await writeCopilotMemory(store, { enabled: false });
  assert.equal(optedOut.enabled, false);
});

test('formatCopilotMemoryForBootstrap redacts secrets (including full PEM blocks) and strictly bounds output to 16384 bytes', () => {
  const redacted = formatCopilotMemoryForBootstrap(
    [
      '## Notes',
      '- Never store sk-1234567890abcdef or ATATT1234567890',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEASuperSecretKeyBodyLine1',
      'MIIEowIBAAKCAQEASuperSecretKeyBodyLine2',
      '-----END RSA PRIVATE KEY-----',
      '- Keep this safe line.',
    ].join('\n'),
  );
  assert.doesNotMatch(redacted, /sk-1234567890abcdef/);
  assert.doesNotMatch(redacted, /ATATT1234567890/);
  assert.doesNotMatch(redacted, /SuperSecretKeyBodyLine/);
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /Keep this safe line\./);

  const huge = formatCopilotMemoryForBootstrap('é'.repeat(MAX_COPILOT_MEMORY_BYTES));
  assert.ok(Buffer.byteLength(huge, 'utf8') <= MAX_COPILOT_MEMORY_BYTES);
  assert.match(huge, /truncated to 16384 bytes/);
});

test('controller getMemory, setMemory, and appendMemory serialize writes, enforce authorization, refresh bootstrap.md, and audit', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-memory-controller-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(home);
  const { controller } = testController({
    home,
    checkout: '/operator/farmslot',
    buildBootstrap: async ({ runtime, checkout }) => {
      const memory = await readCopilotMemory(store);
      return buildCopilotBootstrapBrief({
        generatedAt: '2026-12-03T00:00:00.000Z',
        operatorMemory: { enabled: memory.enabled, content: memory.content },
        runtime,
        checkout,
        savedMemory: '',
      });
    },
  });

  const initial = await controller.getMemory();
  assert.equal(initial.enabled, false);
  assert.equal(initial.content, '');

  let authorized = false;
  const enabled = await controller.setMemory(
    { enabled: true, content: '## Preferences\n- Always cite run IDs.\n' },
    () => {
      authorized = true;
    },
  );
  assert.equal(authorized, true);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.bootstrapRefreshed, true);

  let bootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.match(bootstrap, /## Operator Memory \(Curated\)/);
  assert.match(bootstrap, /Always cite run IDs\./);

  const appended = await controller.appendMemory({
    entry: 'Default canary machine is macpro.',
    section: 'Preferences',
  });
  assert.equal(appended.appended, true);
  assert.equal(appended.bootstrapRefreshed, true);
  bootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.match(bootstrap, /Default canary machine is macpro\./);

  // Disabling omits MEMORY.md completely from bootstrap.md.
  const disabled = await controller.setMemory({ enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.bootstrapRefreshed, true);
  bootstrap = await readFile(store.bootstrapPath, 'utf8');
  assert.doesNotMatch(bootstrap, /## Operator Memory \(Curated\)/);
  assert.doesNotMatch(bootstrap, /Always cite run IDs\./);

  const auditLines = (await readFile(store.auditPath, 'utf8')).trim().split('\n');
  assert.ok(auditLines.some((line) => line.includes('"action":"memory-update"')));
  // Raw memory content and section headings must not leak into audit logs.
  assert.ok(!auditLines.some((line) => line.includes('Always cite run IDs')));
  assert.ok(!auditLines.some((line) => line.includes('Preferences')));
});

test('buildLiveCopilotBootstrapBrief wires opt-in memory and ignores unreadable optional memory without blocking startup', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-memory-live-brief-'));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) {
      delete process.env.FARMSLOT_HOME;
    } else {
      process.env.FARMSLOT_HOME = previousHome;
    }
    await rm(home, { recursive: true, force: true });
  });
  const store = new CopilotRuntimeStore(home);
  const runtime = {
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
    safetyTier: 'sandboxed',
  };
  const checkout = {
    path: '/operator/farmslot',
    branch: 'feat/copilot-opt-in-memory',
    head: '0123456789abcdef0123456789abcdef01234567',
    dirtyFileCount: 0,
    dirtyPaths: [],
  };

  // Default disabled: omitted from live bootstrap brief.
  const briefArgs = {
    runtime,
    checkout,
    store,
    loadSavedMemory: async () => '',
    loadProjects: async () => [],
  };
  const initialBrief = await buildLiveCopilotBootstrapBrief(briefArgs);
  assert.doesNotMatch(initialBrief, /## Operator Memory \(Curated\)/);

  // Enabled + appended: included in live bootstrap brief.
  await writeCopilotMemory(store, { enabled: true });
  await appendCopilotMemory(store, {
    entry: 'Prefer macpro for canary builds.',
    section: 'Fleet',
  });
  const enabledBrief = await buildLiveCopilotBootstrapBrief(briefArgs);
  assert.match(enabledBrief, /## Operator Memory \(Curated\)/);
  assert.match(enabledBrief, /Prefer macpro for canary builds\./);

  // Opt-out: omitted again.
  await writeCopilotMemory(store, { enabled: false });
  const disabledBrief = await buildLiveCopilotBootstrapBrief(briefArgs);
  assert.doesNotMatch(disabledBrief, /## Operator Memory \(Curated\)/);
  assert.doesNotMatch(disabledBrief, /Prefer macpro for canary builds\./);

  // Corrupt memory-config.json must never block Co-Pilot bootstrap generation.
  await writeFile(store.memoryConfigPath, '{not valid json', 'utf8');
  const resilientBrief = await buildLiveCopilotBootstrapBrief(briefArgs);
  assert.match(resilientBrief, /## Co-Pilot Soul \(SOUL\.md\)/);
  assert.doesNotMatch(resilientBrief, /## Operator Memory \(Curated\)/);
});
