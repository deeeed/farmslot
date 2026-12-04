import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_PERSISTED_CHAT_ARTIFACTS,
  MAX_STANDALONE_HTML_ARTIFACT_BYTES,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { CopilotArtifactsStore } from './artifacts-store.js';
import { CopilotRuntimeController } from './controller.js';
import { CopilotRuntimeStore } from './session-store.js';

function visualFence(payload: Record<string, unknown>): string {
  return `\`\`\`farmslot-card\n${JSON.stringify({ version: 1, kind: 'visual', annotatable: true, ...payload })}\n\`\`\``;
}

test('CopilotArtifactsStore persists atomically (0600), survives restart, deduplicates, and evicts oldest beyond 30', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-artifacts-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storeDir = path.join(root, 'copilot-runtime');
  let tick = 1_700_000_000_000;
  const now = () => {
    tick += 1000;
    return new Date(tick);
  };

  const store = new CopilotArtifactsStore({ dir: storeDir, now });
  const ids: string[] = [];
  for (let i = 1; i <= 35; i += 1) {
    const res = await store.recordVisualCard({
      sessionId: 'sess-1',
      entryKey: i,
      cardIndex: 0,
      card: {
        version: 1,
        kind: 'visual',
        id: `vis-${i}`,
        title: `Diagram #${i}`,
        summary: `Summary ${i}`,
        html: `<div id="n-${i}">Diagram ${i}</div>`,
        annotatable: true,
      },
    });
    assert.equal(res.created, true);
    ids.push(res.artifact.id);
  }

  // Verify 0600 permissions on recent-artifacts.json.
  const indexStat = await stat(store.indexPath);
  assert.equal(indexStat.mode & 0o777, 0o600);

  // Deduplicating an existing item updates it in place and moves it to newest.
  const updated = await store.recordVisualCard({
    sessionId: 'sess-1',
    entryKey: 10,
    cardIndex: 0,
    card: {
      version: 1,
      kind: 'visual',
      id: 'vis-10',
      title: 'Diagram #10 Updated',
      html: '<div id="n-10">Updated</div>',
      annotatable: true,
    },
  });
  assert.equal(updated.created, false);
  assert.equal(updated.artifact.id, ids[9]);

  // Reload from a fresh store instance to prove durability across restart.
  const reloaded = new CopilotArtifactsStore({ dir: storeDir });
  const listed = await reloaded.list();
  assert.equal(listed.maxItems, MAX_PERSISTED_CHAT_ARTIFACTS);
  assert.equal(listed.artifacts.length, MAX_PERSISTED_CHAT_ARTIFACTS);
  assert.equal(listed.artifacts[0]?.title, 'Diagram #10 Updated');
  assert.equal(listed.artifacts[1]?.title, 'Diagram #35');

  // Oldest 5 entries (vis-1..vis-5) were evicted along with their payload blobs.
  for (let i = 0; i < 5; i += 1) {
    const evictedId = ids[i]!;
    assert.equal(
      listed.artifacts.some((item) => item.id === evictedId),
      false,
    );
    assert.equal(existsSync(path.join(store.blobsDir, `${evictedId}.json`)), false);
  }

  // Persisted record returns full HTML + card metadata.
  const fetched = await reloaded.get({ id: updated.artifact.id });
  assert.equal(fetched.artifact.title, 'Diagram #10 Updated');
  assert.equal(fetched.artifact.html, '<div id="n-10">Updated</div>');
  assert.equal(fetched.artifact.card?.kind, 'visual');
});

test('CopilotArtifactsStore enforces .html extension, lstat/realpath confinement, symlink escape rejection, 2 MiB cap, and opaque IDs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-artifacts-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storeDir = path.join(root, 'copilot-runtime');
  const allowedDir = path.join(root, 'allowed');
  const outsideDir = path.join(root, 'outside');
  await mkdir(allowedDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const validHtmlPath = path.join(allowedDir, 'board.html');
  await writeFile(
    validHtmlPath,
    '<!DOCTYPE html><html><head><title>Release Board</title></head><body><h1>Ready</h1></body></html>',
    'utf8',
  );
  const nonHtmlPath = path.join(allowedDir, 'notes.txt');
  await writeFile(nonHtmlPath, 'not html', 'utf8');
  const outsideHtmlPath = path.join(outsideDir, 'secret.html');
  await writeFile(outsideHtmlPath, '<h1>Secret</h1>', 'utf8');
  const directSymlinkPath = path.join(allowedDir, 'linked.html');
  await symlink(validHtmlPath, directSymlinkPath);
  const escapeDirSymlink = path.join(allowedDir, 'escape-dir');
  await symlink(outsideDir, escapeDirSymlink);
  const escapeFilePath = path.join(escapeDirSymlink, 'secret.html');
  const hugeHtmlPath = path.join(allowedDir, 'huge.html');
  await writeFile(
    hugeHtmlPath,
    `<!DOCTYPE html><body>${'x'.repeat(MAX_STANDALONE_HTML_ARTIFACT_BYTES + 10)}</body>`,
    'utf8',
  );

  const store = new CopilotArtifactsStore({
    dir: storeDir,
    allowlistedRoots: () => [allowedDir],
    checkoutDir: () => allowedDir,
    readRetainedRunHtml: async ({ runId, artifactPath }) => {
      if (runId === 'run-eval-1' && artifactPath === 'artifacts/report.html') {
        return {
          html: '<!DOCTYPE html><html><head><title>Eval Run Report</title></head><body><p>Pass</p></body></html>',
          bundleDigest: 'a'.repeat(64),
        };
      }
      throw new Error('not found');
    },
  });

  // Valid local HTML inside allowlisted root succeeds without leaking raw host path.
  const registered = await store.register({ filePath: validHtmlPath });
  assert.equal(registered.created, true);
  assert.equal(registered.artifact.kind, 'html');
  assert.equal(registered.artifact.title, 'Release Board');
  assert.equal(registered.artifact.sourceKind, 'registered-html');
  assert.equal(registered.artifact.httpPath, `/api/copilot-artifact?id=${registered.artifact.id}`);
  const serialized = JSON.stringify(registered);
  assert.equal(serialized.includes(allowedDir), false);
  assert.equal(serialized.includes(validHtmlPath), false);

  // Rejects non-.html, outside allowlist, direct symlink, parent-dir symlink escape, and >2 MiB files.
  await assert.rejects(() => store.register({ filePath: nonHtmlPath }), /Only \.html files/);
  await assert.rejects(() => store.register({ filePath: outsideHtmlPath }), /outside allowlisted/);
  await assert.rejects(() => store.register({ filePath: directSymlinkPath }), /symlinked HTML/);
  await assert.rejects(
    () => store.register({ filePath: escapeFilePath }),
    /symlinked artifact directory|outside allowlisted/,
  );
  await assert.rejects(() => store.register({ filePath: hugeHtmlPath }), /exceeds 2097152-byte/);

  // Param type validation throws structured GatewayMethodError('INVALID_PARAMS') rather than TypeError.
  const invalidRegisterPayload = JSON.parse(
    JSON.stringify({ filePath: validHtmlPath, title: 123 }),
  );
  await assert.rejects(
    () => store.register(invalidRegisterPayload),
    (error: unknown) =>
      error instanceof GatewayMethodError &&
      error.code === 'INVALID_PARAMS' &&
      /title must be a string/.test(error.message),
  );
  const invalidListPayload = JSON.parse('{"kind":"invalid"}');
  await assert.rejects(
    () => store.list(invalidListPayload),
    (error: unknown) =>
      error instanceof GatewayMethodError &&
      error.code === 'INVALID_PARAMS' &&
      /kind must be/.test(error.message),
  );

  // Retained run HTML registration succeeds and rejects path traversal / non-.html.
  const runLinked = await store.register({
    runId: 'run-eval-1',
    artifactPath: 'artifacts/report.html',
  });
  assert.equal(runLinked.created, true);
  assert.equal(runLinked.artifact.runId, 'run-eval-1');
  assert.equal(runLinked.artifact.reportPath, 'artifacts/report.html');
  assert.equal(runLinked.artifact.bundleDigest, 'a'.repeat(64));
  const fetchedRun = await store.get({ id: runLinked.artifact.id });
  assert.match(fetchedRun.artifact.html, /Eval Run Report/);

  await assert.rejects(
    () => store.register({ runId: 'run-eval-1', artifactPath: '../outside.html' }),
    /safe relative \.html path/,
  );
  await assert.rejects(
    () => store.register({ runId: 'run-eval-1', artifactPath: 'artifacts/report.md' }),
    /safe relative \.html path/,
  );
});

test('CopilotRuntimeController auto-indexes visual cards from assistant turns and retains them across Co-Pilot rollover', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-copilot-rollover-art-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new CopilotRuntimeStore(root);
  const checkoutDir = path.join(root, 'checkout');
  await mkdir(checkoutDir, { recursive: true });

  const sessionEvents = new Map<string, NativeSessionEvent[]>();
  const sessions = new Map<string, NativeSessionInfo>();
  let activeSessionId = 'sess-old';

  const makeSession = (id: string, state: NativeSessionInfo['state']): NativeSessionInfo => ({
    id,
    executionNodeId: 'local',
    hostPid: 1,
    ownerPrincipalId: 'principal-owner',
    runner: 'codex',
    executable: '/usr/local/bin/codex',
    accountMode: 'native',
    cwd: checkoutDir,
    mode: 'default',
    state,
    generation: '1',
    version: '1.0.0',
    nativeSessionId: `native-${id}`,
    accountContextId: 'acct-1',
    model: 'gpt-5',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      interrupt: true,
      steer: true,
      questions: true,
      approvals: true,
      resume: false,
    },
  });

  sessions.set(activeSessionId, makeSession(activeSessionId, 'idle'));
  sessionEvents.set(activeSessionId, [
    {
      sessionId: activeSessionId,
      generation: '1',
      sequence: 1,
      commandId: 'cmd-1',
      turnId: 'turn-1',
      at: '2026-12-04T00:00:10.000Z',
      type: 'text.delta',
      text: `Here is the architecture:\n\n${visualFence({
        id: 'arch-1',
        title: 'Gateway Event Pipeline',
        summary: 'Shows native session observation and artifact indexing.',
        html: '<div id="arch"><svg viewBox="0 0 100 40"><rect width="100" height="40"/></svg></div>',
      })}`,
    },
    {
      sessionId: activeSessionId,
      generation: '1',
      sequence: 2,
      commandId: 'cmd-1',
      turnId: 'turn-1',
      at: '2026-12-04T00:00:12.000Z',
      type: 'turn.completed',
      status: 'completed',
    },
  ]);

  const controller = new CopilotRuntimeController({
    store,
    checkout: checkoutDir,
    owner: () => 'principal-owner',
    hygieneCheckIntervalMs: 0,
    buildBootstrap: async () => '# deterministic test bootstrap',
    tmux: { listCandidates: async () => [], kill: async () => {} },
    inspectCheckout: async (p) => ({
      path: p,
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      dirtyPaths: [],
    }),
    observeCheckout: async () => async () => {},
    observeNative: () => () => {},
    probeProvider: async () => ({ reachable: true, checkedAt: '2026-12-04T00:00:00.000Z' }),
    native: {
      ensure: async (_owner, spec) => {
        activeSessionId = spec.sessionId;
        const info = makeSession(activeSessionId, 'idle');
        sessions.set(activeSessionId, info);
        if (!sessionEvents.has(activeSessionId)) sessionEvents.set(activeSessionId, []);
        return info;
      },
      inspect: async (_owner, id) => {
        const info = sessions.get(id);
        if (!info) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
        return info;
      },
      read: async (_owner, id, cursor = 0) => {
        const info = sessions.get(id);
        if (!info) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
        const all = sessionEvents.get(id) ?? [];
        const events = all.filter((e) => e.sequence > cursor);
        return {
          session: info,
          events,
          cursor: events.at(-1)?.sequence ?? cursor,
          hasMore: false,
          pendingRequests: [],
          commands: [],
        };
      },
      commandStatus: async (_owner, id, commandId) => {
        const info = sessions.get(id);
        if (!info) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
        return {
          session: info,
          receipt: {
            commandId,
            generation: info.generation,
            submitted: true,
            accepted: true,
            state: 'completed',
          },
        };
      },
      send: async (_owner, id, commandId) => {
        const info = sessions.get(id)!;
        return {
          commandId,
          generation: info.generation,
          submitted: true,
          accepted: true,
          state: 'completed',
          session: info,
        };
      },
      close: async (_owner, id) => {
        const info = sessions.get(id);
        if (info) sessions.set(id, { ...info, state: 'closed' });
      },
    },
  });
  t.after(() => controller.dispose());

  // Seed persisted session pointing at sess-old so initialize() reconciles and indexes turn-1.
  const checkout = {
    path: checkoutDir,
    branch: 'main',
    head: 'abc1234',
    dirtyFileCount: 0,
    dirtyPaths: [],
  };
  await store.save({
    schemaVersion: 1,
    nativeOwnerPrincipalId: 'principal-owner',
    session: {
      runtimeId: 'gateway-copilot',
      status: 'running',
      nativeSession: { sessionId: activeSessionId, executionNodeId: 'local' },
      runner: 'codex',
      model: 'gpt-5',
      autostart: false,
      safetyTier: 'sandboxed',
      checkout,
      workload: {
        severity: 'normal',
        totals: {
          implementation: 0,
          review: 0,
          reviewRework: 0,
          ciFix: 0,
          fullQa: 0,
          recipe: 0,
          prepare: 0,
          devServer: 0,
          copilot: 1,
          total: 1,
        },
        hosts: [],
        policy: {
          singleton: true,
          automaticCancellation: false,
          automaticDispatch: false,
          automaticFanOut: false,
        },
      },
      lastDelivery: { id: 'none', state: 'idle', requestedAt: '2026-12-04T00:00:00.000Z' },
      updatedAt: '2026-12-04T00:00:00.000Z',
      dangerousLaunch: {
        fingerprint: 'fp',
        typedPhrase: 'ENABLE DANGEROUS CO-PILOT',
        warning: 'warn',
        checkout: checkoutDir,
        branch: 'main',
        head: 'abc1234',
        dirtyFileCount: 0,
        runner: 'codex',
        model: 'gpt-5',
        safetyTier: 'dangerous',
      },
    },
  });

  await controller.initialize();
  const beforeRollover = await controller.listArtifacts();
  assert.equal(beforeRollover.artifacts.length, 1);
  assert.equal(beforeRollover.artifacts[0]?.title, 'Gateway Event Pipeline');
  assert.equal(beforeRollover.artifacts[0]?.sessionId, 'sess-old');

  // Perform a Co-Pilot session rotation/rollover to a fresh native session.
  const rotated = await controller.start({ mode: 'rotate', reason: 'context-threshold-65%' });
  assert.equal(rotated.rotated, true);
  assert.notEqual(rotated.session.nativeSession?.sessionId, 'sess-old');

  // The diagram emitted before rollover remains accessible via listArtifacts & getArtifact!
  const afterRollover = await controller.listArtifacts();
  assert.equal(afterRollover.artifacts.length, 1);
  assert.equal(afterRollover.artifacts[0]?.title, 'Gateway Event Pipeline');
  const full = await controller.getArtifact({ id: afterRollover.artifacts[0]!.id });
  assert.match(full.artifact.html, /id="arch"/);
  assert.equal(full.artifact.card?.annotatable, true);
});

test('CopilotArtifactsStore recovers from corrupt index, preserves replay ordering, sweeps orphan blobs, and splits post-tool visuals', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-artifacts-durability-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const storeDir = path.join(root, 'copilot');
  await mkdir(path.join(storeDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(storeDir, 'recent-artifacts.json'), '{not valid json', 'utf8');
  const orphanPath = path.join(storeDir, 'artifacts', `${'f'.repeat(64)}.html`);
  await writeFile(orphanPath, '<html>orphan</html>', 'utf8');

  const allowedDir = path.join(root, 'allowed');
  await mkdir(allowedDir, { recursive: true });
  const boardHtml = path.join(allowedDir, 'board.html');
  await writeFile(
    boardHtml,
    '<html><head><title>Newer Board</title></head><body>ok</body></html>',
    'utf8',
  );

  const store = new CopilotArtifactsStore({
    dir: storeDir,
    maxItems: 2,
    allowlistedRoots: () => [allowedDir],
    checkoutDir: () => allowedDir,
  });

  // Corrupt index recovers cleanly to empty list while preserving existing blobs for manual
  // recovery alongside the quarantined `.corrupt.*` file.
  const recovered = await store.list();
  assert.deepEqual(recovered.artifacts, []);
  await stat(orphanPath);

  // On normal startup (non-corrupt index), artifact-owned orphan blobs and abandoned temp files
  // are swept, while unrelated sibling runtime temp files (e.g. session.json.tmp.*) are preserved.
  const cleanDir = path.join(root, 'clean-sweep');
  await mkdir(path.join(cleanDir, 'artifacts'), { recursive: true });
  const sweepOrphanBlob = path.join(cleanDir, 'artifacts', `${'e'.repeat(64)}.html`);
  const sweepAbandonedIndexTmp = path.join(
    cleanDir,
    'recent-artifacts.json.tmp.99999.11111111-1111-4111-8111-111111111111',
  );
  const sweepAbandonedBlobTmp = path.join(
    cleanDir,
    'artifacts',
    `${'d'.repeat(64)}.html.tmp.99999.11111111-1111-4111-8111-111111111111`,
  );
  const unrelatedSessionTmp = path.join(
    cleanDir,
    'session.json.tmp.123.00000000-0000-0000-0000-000000000000',
  );
  await writeFile(sweepOrphanBlob, '<html>orphan</html>', 'utf8');
  await writeFile(sweepAbandonedIndexTmp, '{"partial":true', 'utf8');
  await writeFile(sweepAbandonedBlobTmp, '<html>partial', 'utf8');
  await writeFile(unrelatedSessionTmp, '{"session":true}', 'utf8');
  const cleanStore = new CopilotArtifactsStore({ dir: cleanDir });
  assert.deepEqual((await cleanStore.list()).artifacts, []);
  await assert.rejects(() => stat(sweepOrphanBlob), { code: 'ENOENT' });
  await assert.rejects(() => stat(sweepAbandonedIndexTmp), { code: 'ENOENT' });
  await assert.rejects(() => stat(sweepAbandonedBlobTmp), { code: 'ENOENT' });
  await stat(unrelatedSessionTmp);

  // Full 30-item restart replay: replaying an older historical visual must NOT evict newer HTML reports.
  const fullCapDir = path.join(root, 'full-cap');
  let capClock = Date.parse('2026-12-04T01:00:00.000Z');
  const fullStore = new CopilotArtifactsStore({
    dir: fullCapDir,
    maxItems: 30,
    now: () => new Date((capClock += 1_000)),
    readRetainedRunHtml: async (lookup) => ({
      html: `<html><body><h1>${lookup.runId}</h1></body></html>`,
      bundleDigest: 'b'.repeat(64),
    }),
  });
  for (let idx = 1; idx <= 30; idx += 1) {
    await fullStore.linkRunHtmlReport({
      runId: `run-${idx}`,
      reportPath: 'artifacts/report.html',
    });
  }
  const fullStoreRestarted = new CopilotArtifactsStore({
    dir: fullCapDir,
    maxItems: 30,
    now: () => new Date(capClock + 1_000),
  });
  const beforeFullReplay = await fullStoreRestarted.list();
  assert.equal(beforeFullReplay.artifacts.length, 30);
  const historicalReplay = await fullStoreRestarted.recordVisualCard({
    sessionId: 'sess-ancient',
    entryKey: 1,
    cardIndex: 0,
    at: '2026-12-04T00:00:01.000Z',
    card: {
      version: 1,
      kind: 'visual',
      id: 'v-ancient',
      title: 'Ancient Diagram',
      html: '<div>ancient</div>',
      annotatable: true,
    },
  });
  assert.equal(historicalReplay.created, false);
  const afterFullReplay = await fullStoreRestarted.list();
  assert.equal(afterFullReplay.artifacts.length, 30);
  assert.deepEqual(
    afterFullReplay.artifacts.map((item) => item.id),
    beforeFullReplay.artifacts.map((item) => item.id),
  );

  // Record an older visual, then a newer HTML board; replaying the older visual must NOT re-promote it.
  const firstVisual = await store.recordVisualCard({
    sessionId: 'sess-1',
    entryKey: 10,
    cardIndex: 0,
    card: {
      version: 1,
      kind: 'visual',
      id: 'v-old',
      title: 'Old Diagram',
      html: '<div id="old">Old</div>',
      annotatable: true,
    },
  });
  const board = await store.register({ filePath: boardHtml });
  const replayed = await store.recordVisualCard({
    sessionId: 'sess-1',
    entryKey: 10,
    cardIndex: 0,
    card: {
      version: 1,
      kind: 'visual',
      id: 'v-old',
      title: 'Old Diagram',
      html: '<div id="old">Old</div>',
      annotatable: true,
    },
  });
  assert.equal(replayed.created, false);
  const ordered = await store.list();
  assert.equal(ordered.artifacts[0]?.id, board.artifact.id);
  assert.equal(ordered.artifacts[1]?.id, firstVisual.artifact.id);

  // Verify post-tool visual cards split at tool boundaries so entryKey matches nativeTimeline.
  const splitStoreDir = path.join(root, 'split-copilot');
  const runtimeStore = new CopilotRuntimeStore(splitStoreDir);
  const checkoutDir = path.join(root, 'checkout');
  await mkdir(checkoutDir, { recursive: true });
  const sessionInfo: NativeSessionInfo = {
    id: 'sess-split',
    executionNodeId: 'local',
    hostPid: 1,
    ownerPrincipalId: 'owner',
    runner: 'codex',
    executable: '/usr/local/bin/codex',
    accountMode: 'native',
    cwd: checkoutDir,
    mode: 'default',
    state: 'idle',
    generation: '1',
    version: '1.0.0',
    nativeSessionId: 'native-split',
    accountContextId: 'acct-1',
    model: 'gpt-5',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      interrupt: true,
      steer: true,
      questions: true,
      approvals: true,
      resume: false,
    },
  };
  const splitEvents: NativeSessionEvent[] = [
    {
      sessionId: 'sess-split',
      generation: '1',
      sequence: 1,
      commandId: 'cmd-1',
      turnId: 'turn-1',
      at: '2026-12-04T00:00:01.000Z',
      type: 'text.delta',
      text: visualFence({ id: 'pre-tool', title: 'Pre-Tool', html: '<div>pre</div>' }),
    },
    {
      sessionId: 'sess-split',
      generation: '1',
      sequence: 2,
      commandId: 'cmd-1',
      turnId: 'turn-1',
      at: '2026-12-04T00:00:02.000Z',
      type: 'tool.started',
      nativeId: 't1',
      tool: { name: 'bash' },
    },
    {
      sessionId: 'sess-split',
      generation: '1',
      sequence: 3,
      commandId: 'cmd-1',
      turnId: 'turn-1',
      at: '2026-12-04T00:00:03.000Z',
      type: 'tool.completed',
      nativeId: 't1',
      tool: { name: 'bash', status: 'completed' },
    },
    {
      sessionId: 'sess-split',
      generation: '1',
      sequence: 4,
      commandId: 'cmd-1',
      turnId: 'turn-1',
      at: '2026-12-04T00:00:04.000Z',
      type: 'text.delta',
      text: visualFence({ id: 'post-tool', title: 'Post-Tool', html: '<div>post</div>' }),
    },
    {
      sessionId: 'sess-split',
      generation: '1',
      sequence: 5,
      commandId: 'cmd-1',
      turnId: 'turn-1',
      at: '2026-12-04T00:00:05.000Z',
      type: 'turn.completed',
      status: 'completed',
    },
  ];
  await runtimeStore.save({
    schemaVersion: 1,
    nativeOwnerPrincipalId: 'owner',
    session: {
      runtimeId: 'gateway-copilot',
      status: 'running',
      nativeSession: { sessionId: 'sess-split', executionNodeId: 'local' },
      runner: 'codex',
      model: 'gpt-5',
      autostart: false,
      safetyTier: 'sandboxed',
      checkout: {
        path: checkoutDir,
        branch: 'main',
        head: 'abc',
        dirtyFileCount: 0,
        dirtyPaths: [],
      },
      workload: {
        severity: 'normal',
        totals: {
          implementation: 0,
          review: 0,
          reviewRework: 0,
          ciFix: 0,
          fullQa: 0,
          recipe: 0,
          prepare: 0,
          devServer: 0,
          copilot: 1,
          total: 1,
        },
        hosts: [],
        policy: {
          singleton: true,
          automaticCancellation: false,
          automaticDispatch: false,
          automaticFanOut: false,
        },
      },
      lastDelivery: { id: 'none', state: 'idle', requestedAt: '2026-12-04T00:00:00.000Z' },
      updatedAt: '2026-12-04T00:00:00.000Z',
      dangerousLaunch: {
        fingerprint: 'fp',
        typedPhrase: 'ENABLE DANGEROUS CO-PILOT',
        warning: 'warn',
        checkout: checkoutDir,
        branch: 'main',
        head: 'abc',
        dirtyFileCount: 0,
        runner: 'codex',
        model: 'gpt-5',
        safetyTier: 'dangerous',
      },
    },
  });
  const splitController = new CopilotRuntimeController({
    store: runtimeStore,
    checkout: checkoutDir,
    owner: () => 'owner',
    hygieneCheckIntervalMs: 0,
    buildBootstrap: async () => '# deterministic test bootstrap',
    tmux: { listCandidates: async () => [], kill: async () => {} },
    inspectCheckout: async (p) => ({
      path: p,
      branch: 'main',
      head: 'abc',
      dirtyFileCount: 0,
      dirtyPaths: [],
    }),
    observeCheckout: async () => async () => {},
    observeNative: () => () => {},
    probeProvider: async () => ({ reachable: true, checkedAt: '2026-12-04T00:00:00.000Z' }),
    native: {
      ensure: async () => sessionInfo,
      inspect: async () => sessionInfo,
      read: async (_owner, _id, cursor = 0) => {
        const events = splitEvents.filter((e) => e.sequence > cursor);
        return {
          session: sessionInfo,
          events,
          cursor: events.at(-1)?.sequence ?? cursor,
          hasMore: false,
          pendingRequests: [],
          commands: [],
        };
      },
      commandStatus: async (_owner, _id, commandId) => ({
        session: sessionInfo,
        receipt: {
          commandId,
          generation: '1',
          submitted: true,
          accepted: true,
          state: 'completed',
        },
      }),
      send: async (_owner, _id, commandId) => ({
        commandId,
        generation: '1',
        submitted: true,
        accepted: true,
        state: 'completed',
        session: sessionInfo,
      }),
      close: async () => {},
    },
  });
  t.after(() => splitController.dispose());
  await splitController.initialize();
  const splitListed = await splitController.listArtifacts();
  const pre = splitListed.artifacts.find((item) => item.cardId === 'pre-tool');
  const post = splitListed.artifacts.find((item) => item.cardId === 'post-tool');
  assert.equal(pre?.entryKey, 1);
  assert.equal(pre?.cardIndex, 0);
  assert.equal(post?.entryKey, 4);
  assert.equal(post?.cardIndex, 0);
});

test('CopilotRuntimeController serializes concurrent autoRollover=false artifact polls and awaits in dispose()', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-copilot-poll-serial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeStore = new CopilotRuntimeStore(root);
  const checkoutDir = path.join(root, 'checkout');
  await mkdir(checkoutDir, { recursive: true });

  const sessionInfo: NativeSessionInfo = {
    id: 'sess-serial',
    executionNodeId: 'local',
    hostPid: 1,
    ownerPrincipalId: 'owner',
    runner: 'codex',
    executable: '/usr/local/bin/codex',
    accountMode: 'native',
    cwd: checkoutDir,
    mode: 'default',
    state: 'idle',
    generation: '1',
    version: '1.0.0',
    nativeSessionId: 'native-serial',
    accountContextId: 'acct-1',
    model: 'gpt-5',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      interrupt: true,
      steer: true,
      questions: true,
      approvals: true,
      resume: false,
    },
  };
  await runtimeStore.save({
    schemaVersion: 1,
    nativeOwnerPrincipalId: 'owner',
    session: {
      runtimeId: 'gateway-copilot',
      status: 'running',
      autoRollover: false,
      nativeSession: { sessionId: 'sess-serial', executionNodeId: 'local' },
      runner: 'codex',
      model: 'gpt-5',
      autostart: false,
      safetyTier: 'sandboxed',
      checkout: {
        path: checkoutDir,
        branch: 'main',
        head: 'abc',
        dirtyFileCount: 0,
        dirtyPaths: [],
      },
      workload: {
        severity: 'normal',
        totals: {
          implementation: 0,
          review: 0,
          reviewRework: 0,
          ciFix: 0,
          fullQa: 0,
          recipe: 0,
          prepare: 0,
          devServer: 0,
          copilot: 1,
          total: 1,
        },
        hosts: [],
        policy: {
          singleton: true,
          automaticCancellation: false,
          automaticDispatch: false,
          automaticFanOut: false,
        },
      },
      lastDelivery: { id: 'none', state: 'idle', requestedAt: '2026-12-04T00:00:00.000Z' },
      updatedAt: '2026-12-04T00:00:00.000Z',
      dangerousLaunch: {
        fingerprint: 'fp',
        typedPhrase: 'ENABLE DANGEROUS CO-PILOT',
        warning: 'warn',
        checkout: checkoutDir,
        branch: 'main',
        head: 'abc',
        dirtyFileCount: 0,
        runner: 'codex',
        model: 'gpt-5',
        safetyTier: 'dangerous',
      },
    },
  });

  let notifyNative: (() => void) | undefined;
  let activeReads = 0;
  let maxConcurrentReads = 0;
  let releaseFirstLiveRead: (() => void) | undefined;
  let firstLiveReadStarted: (() => void) | undefined;
  const firstLiveReadGate = new Promise<void>((resolve) => {
    releaseFirstLiveRead = resolve;
  });
  const firstLiveReadEntered = new Promise<void>((resolve) => {
    firstLiveReadStarted = resolve;
  });
  let livePollCalls = 0;
  const events: NativeSessionEvent[] = [];

  const controller = new CopilotRuntimeController({
    store: runtimeStore,
    checkout: checkoutDir,
    owner: () => 'owner',
    hygieneCheckIntervalMs: 0,
    buildBootstrap: async () => '# deterministic test bootstrap',
    tmux: { listCandidates: async () => [], kill: async () => {} },
    inspectCheckout: async (p) => ({
      path: p,
      branch: 'main',
      head: 'abc',
      dirtyFileCount: 0,
      dirtyPaths: [],
    }),
    observeCheckout: async () => async () => {},
    observeNative: (_owner, cb) => {
      notifyNative = cb;
      return () => {
        notifyNative = undefined;
      };
    },
    probeProvider: async () => ({ reachable: true, checkedAt: '2026-12-04T00:00:00.000Z' }),
    native: {
      ensure: async () => sessionInfo,
      inspect: async () => sessionInfo,
      read: async (_owner, _id, cursor = 0) => {
        activeReads += 1;
        maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
        try {
          const fresh = events.filter((e) => e.sequence > cursor);
          if (fresh.length > 0 && livePollCalls === 0) {
            livePollCalls += 1;
            firstLiveReadStarted?.();
            await firstLiveReadGate;
          }
          return {
            session: sessionInfo,
            events: fresh,
            cursor: fresh.at(-1)?.sequence ?? cursor,
            hasMore: false,
            pendingRequests: [],
            commands: [],
          };
        } finally {
          activeReads -= 1;
        }
      },
      commandStatus: async (_owner, _id, commandId) => ({
        session: sessionInfo,
        receipt: {
          commandId,
          generation: '1',
          submitted: true,
          accepted: true,
          state: 'completed',
        },
      }),
      send: async (_owner, _id, commandId) => ({
        commandId,
        generation: '1',
        submitted: true,
        accepted: true,
        state: 'completed',
        session: sessionInfo,
      }),
      close: async () => {},
    },
  });

  await controller.initialize();
  assert.ok(notifyNative, 'expected observeNative subscription');

  events.push(
    {
      sessionId: 'sess-serial',
      generation: '1',
      sequence: 1,
      commandId: 'cmd-live',
      turnId: 'turn-live',
      at: '2026-12-04T00:01:00.000Z',
      type: 'text.delta',
      text: visualFence({ id: 'live-1', title: 'Live Visual', html: '<div>live</div>' }),
    },
    {
      sessionId: 'sess-serial',
      generation: '1',
      sequence: 2,
      commandId: 'cmd-live',
      turnId: 'turn-live',
      at: '2026-12-04T00:01:01.000Z',
      type: 'turn.completed',
      status: 'completed',
    },
  );

  // Fire three concurrent native notifications while the first poll is in flight.
  notifyNative();
  notifyNative();
  notifyNative();
  await firstLiveReadEntered;

  let disposedDone = false;
  const disposePromise = controller.dispose().then(() => {
    disposedDone = true;
  });
  await Promise.resolve();
  assert.equal(disposedDone, false, 'dispose() must wait for in-flight background artifact poll');

  releaseFirstLiveRead?.();
  await disposePromise;

  assert.equal(maxConcurrentReads, 1, 'background artifact polls must never overlap');
  const listed = await controller.listArtifacts();
  assert.equal(listed.artifacts.length, 1);
  assert.equal(listed.artifacts[0]?.cardId, 'live-1');
});
