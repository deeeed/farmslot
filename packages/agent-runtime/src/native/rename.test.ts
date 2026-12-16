import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import {
  Methods,
  NATIVE_SESSION_NAME_MAX_LENGTH,
  type NativeSessionInfo,
  normalizeNativeSessionName,
} from '@farmslot/protocol';

import type { NativeSessionClient } from './client.js';
import { decodeRequest } from './ipc.js';
import { NativeSessionManager } from './manager.js';
import { routeNativeSession } from './service.js';

const fixture = `#!${process.execPath}
if(process.argv.includes('--version')) {console.log('fixture 1');process.exit(0)}
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:m.params.threadId||'native-thread-'+Date.now()}}});
});`;

test('normalizeNativeSessionName validates trimming, clearing, control chars, and length', () => {
  assert.deepEqual(normalizeNativeSessionName(null), { ok: true, name: undefined });
  assert.deepEqual(normalizeNativeSessionName(''), { ok: true, name: undefined });
  assert.deepEqual(normalizeNativeSessionName('  lead  '), { ok: true, name: 'lead' });
  assert.deepEqual(normalizeNativeSessionName('mobile-qa_1'), { ok: true, name: 'mobile-qa_1' });

  for (const invalid of [
    '   ',
    'line1\nline2',
    'tab\there',
    'cr\rhere',
    '\u0000nul',
    'a'.repeat(NATIVE_SESSION_NAME_MAX_LENGTH + 1),
    123,
    {},
    undefined,
  ]) {
    const result = normalizeNativeSessionName(invalid);
    assert.equal(result.ok, false, `expected invalid for ${JSON.stringify(invalid)}`);
  }
});

test('NativeSessionManager.rename persists across reloads, enforces active uniqueness, and clears cleanly', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'native-rename-'));
  const oldPath = process.env.PATH;
  const root = join(cwd, 'state');
  writeFileSync(join(cwd, 'codex'), fixture);
  chmodSync(join(cwd, 'codex'), 0o700);
  process.env.PATH = cwd + delimiter + (oldPath ?? '');

  const manager = new NativeSessionManager(root);
  const createdIds: Array<{ owner: string; id: string }> = [];
  t.after(async () => {
    for (const item of createdIds) {
      await manager.close(item.owner, item.id).catch(() => {});
    }
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(cwd, { recursive: true, force: true });
  });

  const s1 = await manager.create('owner-a', { runner: 'codex', cwd, name: '  lead  ' });
  createdIds.push({ owner: 'owner-a', id: s1.id });
  assert.equal(s1.name, 'lead');

  // Collision with existing active session on create fails closed.
  await assert.rejects(
    manager.create('owner-a', { runner: 'codex', cwd, name: 'lead' }),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_PARAMS',
  );

  // Another owner may use the same name independently.
  const otherOwner = await manager.create('owner-b', { runner: 'codex', cwd, name: 'lead' });
  createdIds.push({ owner: 'owner-b', id: otherOwner.id });
  assert.equal(otherOwner.name, 'lead');

  const s2 = await manager.create('owner-a', { runner: 'codex', cwd });
  createdIds.push({ owner: 'owner-a', id: s2.id });
  assert.equal(s2.name, undefined);

  // Renaming s2 to active s1's name is rejected.
  assert.throws(
    () => manager.rename('owner-a', s2.id, 'lead'),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_PARAMS',
  );

  // Idempotent self-rename succeeds.
  assert.equal(manager.rename('owner-a', s1.id, 'lead').name, 'lead');

  // Rename s2 to a distinct name and verify reload durability.
  const renamed = manager.rename('owner-a', s2.id, '  mobile-qa  ');
  assert.equal(renamed.name, 'mobile-qa');

  const reloaded = new NativeSessionManager(root);
  const reloadedS2 = reloaded.list('owner-a').find((item) => item.id === s2.id);
  assert.equal(reloadedS2?.name, 'mobile-qa');

  // Clearing s1's name frees 'lead' for s2.
  const cleared = manager.rename('owner-a', s1.id, null);
  assert.equal(cleared.name, undefined);
  assert.equal(manager.rename('owner-a', s2.id, 'lead').name, 'lead');

  // Closing s2 frees 'lead' for s1 again.
  await manager.close('owner-a', s2.id);
  assert.equal(manager.rename('owner-a', s1.id, 'lead').name, 'lead');

  // Cross-owner rename fails closed.
  assert.throws(() => manager.rename('owner-b', s1.id, 'stolen'), /not found|owned/i);
});

test('IPC decodeRequest and routeNativeSession validate native.session.rename', async () => {
  assert.deepEqual(
    decodeRequest({ method: 'rename', owner: 'owner-a', id: 'sess-1', name: '  sparks  ' }),
    { method: 'rename', owner: 'owner-a', id: 'sess-1', name: 'sparks' },
  );
  assert.deepEqual(decodeRequest({ method: 'rename', owner: 'owner-a', id: 'sess-1', name: '' }), {
    method: 'rename',
    owner: 'owner-a',
    id: 'sess-1',
    name: null,
  });
  assert.throws(() =>
    decodeRequest({ method: 'rename', owner: 'owner-a', id: 'sess-1', name: 'bad\nname' }),
  );

  const calls: Array<{ owner: string; id: string; name: string | null }> = [];
  const stubClient: Pick<NativeSessionClient, 'executionNodeId' | 'rename'> = {
    executionNodeId: 'local',
    rename: async (owner: string, id: string, name: string | null): Promise<NativeSessionInfo> => {
      calls.push({ owner, id, name });
      return {
        id,
        ...(name ? { name } : {}),
        generation: 'gen-1',
        hostPid: 1,
        runner: 'codex',
        nativeSessionId: 'ns-1',
        ownerPrincipalId: owner,
        executionNodeId: 'local',
        accountContextId: `native-local:${owner}`,
        cwd: '/repo',
        executable: 'codex',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        state: 'idle',
        capabilities: {
          modes: ['default'],
          streaming: true,
          tools: true,
          approvals: true,
          questions: true,
          interrupt: true,
          resume: true,
        },
      };
    },
  };

  const result = (await routeNativeSession(
    stubClient as NativeSessionClient,
    'owner-a',
    Methods.NATIVE_SESSION_RENAME,
    {
      sessionId: 'sess-1',
      name: '  sparks ',
    },
  )) as { session: NativeSessionInfo };
  assert.equal(result.session.name, 'sparks');
  assert.equal(result.session.executionNodeId, 'local');
  assert.equal(result.session.state, 'idle');
  assert.deepEqual(calls, [{ owner: 'owner-a', id: 'sess-1', name: 'sparks' }]);

  await assert.rejects(
    routeNativeSession(
      stubClient as NativeSessionClient,
      'owner-a',
      Methods.NATIVE_SESSION_RENAME,
      {
        sessionId: 'sess-1',
      },
    ),
    { code: 'INVALID_PARAMS' },
  );
  await assert.rejects(
    routeNativeSession(
      stubClient as NativeSessionClient,
      'owner-a',
      Methods.NATIVE_SESSION_RENAME,
      {
        sessionId: 'sess-1',
        name: '   ',
      },
    ),
    { code: 'INVALID_PARAMS' },
  );
});

test('explicit empty-string name clears inherited alias on resume across IPC, service, and manager', async (t) => {
  assert.deepEqual(
    decodeRequest({
      method: 'create',
      owner: 'owner-a',
      params: { runner: 'codex', cwd: '/repo', resumeSessionId: 'ns-prev', name: '' },
    }),
    {
      method: 'create',
      owner: 'owner-a',
      params: { runner: 'codex', cwd: '/repo', resumeSessionId: 'ns-prev', name: '' },
      requester: undefined,
    },
  );

  const routedCreates: Array<Record<string, unknown>> = [];
  const createStub: Pick<NativeSessionClient, 'executionNodeId' | 'create'> = {
    executionNodeId: 'local',
    create: async (_owner, params) => {
      routedCreates.push({ ...params });
      return {
        id: 'sess-2',
        ...(params.name ? { name: params.name } : {}),
        generation: 'gen-2',
        hostPid: 1,
        runner: params.runner,
        nativeSessionId: 'ns-2',
        ownerPrincipalId: 'owner-a',
        executionNodeId: 'local',
        accountContextId: 'native-local:owner-a',
        cwd: params.cwd,
        executable: 'codex',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        state: 'idle',
        capabilities: {
          modes: ['default'],
          streaming: true,
          tools: true,
          approvals: true,
          questions: true,
          interrupt: true,
          resume: true,
        },
      };
    },
  };
  const routedCleared = (await routeNativeSession(
    createStub as NativeSessionClient,
    'owner-a',
    Methods.NATIVE_SESSION_CREATE,
    { runner: 'codex', cwd: '/repo', resumeSessionId: 'ns-prev', name: '' },
  )) as { session: NativeSessionInfo };
  assert.equal(routedCreates.at(-1)?.name, '');
  assert.equal(routedCleared.session.name, undefined);

  const cwd = mkdtempSync(join(tmpdir(), 'native-resume-clear-'));
  const oldPath = process.env.PATH;
  const root = join(cwd, 'state');
  writeFileSync(join(cwd, 'codex'), fixture);
  chmodSync(join(cwd, 'codex'), 0o700);
  process.env.PATH = cwd + delimiter + (oldPath ?? '');

  const manager = new NativeSessionManager(root);
  const createdIds: string[] = [];
  t.after(async () => {
    for (const id of createdIds) {
      await manager.close('owner-a', id).catch(() => {});
    }
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(cwd, { recursive: true, force: true });
  });

  const initial = await manager.create('owner-a', { runner: 'codex', cwd, name: 'pilot-alias' });
  createdIds.push(initial.id);
  assert.equal(initial.name, 'pilot-alias');
  await manager.close('owner-a', initial.id);

  // Anonymous resume inherits the alias when still available.
  const inherited = await manager.create('owner-a', {
    runner: 'codex',
    cwd,
    resumeSessionId: initial.nativeSessionId,
  });
  createdIds.push(inherited.id);
  assert.equal(inherited.name, 'pilot-alias');
  await manager.close('owner-a', inherited.id);

  // Explicit empty-string clear drops the inherited alias even when another active session holds it.
  const holder = await manager.create('owner-a', { runner: 'codex', cwd, name: 'pilot-alias' });
  createdIds.push(holder.id);
  const cleared = await manager.create('owner-a', {
    runner: 'codex',
    cwd,
    resumeSessionId: inherited.nativeSessionId,
    name: '',
  });
  createdIds.push(cleared.id);
  assert.equal(cleared.name, undefined);
});
