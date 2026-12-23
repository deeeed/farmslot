import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol/rpc';

import { sessionWorkRoot, workStoreId } from '../observable-work/index.js';

import type { NativeSessionClient } from './client.js';
import { setup } from './durability.test-support.js';
import { decodeRequest } from './ipc.js';
import { NativeSessionManager } from './manager.js';
import { OBSERVABLE_WORK_RULE } from './observable-work-rule.js';
import { routeNativeSession } from './service.js';

const SKILL = new URL('../../../skills/skills/observable-work/SKILL.md', import.meta.url);

test('the injected rule is the drop-in block of the skill, and nothing more', () => {
  const [, dropIn] = readFileSync(SKILL, 'utf8').split('## Drop-in for AGENTS.md');
  const block = /```markdown\n([\s\S]*?)\n```/.exec(dropIn ?? '')?.[1];
  assert.equal(OBSERVABLE_WORK_RULE, block);
});

test('IPC carries the choice for standalone launches and refuses it for workers', () => {
  const request = (method: string, observableWork: unknown) =>
    decodeRequest({
      method,
      owner: 'owner',
      params: { runner: 'codex', cwd: '/tmp', sessionId: 'x', observableWork },
    });
  for (const choice of [true, false]) {
    const decoded = request('create', choice);
    assert.equal('params' in decoded && decoded.params.observableWork, choice);
  }
  assert.throws(() => request('create', 'yes'), /observableWork must be true or false/);
  assert.throws(() => request('native.worker.ensure', true), /do not accept observableWork/);
});

test('a session gets the rule only when asked, and a resume keeps it', async () => {
  // A host started from inside a chat inherits that chat's root; no launch may report there.
  const { OBSERVABLE_WORK_ROOT: inherited } = process.env;
  process.env.OBSERVABLE_WORK_ROOT = '/another/chat';
  const fixture = setup();
  const manager = new NativeSessionManager(fixture.root);
  // The host's in-process manager behind the client surface the route uses; no IPC daemon.
  const host: Pick<NativeSessionClient, 'executionNodeId' | 'create'> = {
    executionNodeId: 'local',
    create: (owner, params) => manager.create(owner, params),
  };
  const create = async (params: object) => {
    const result = (await routeNativeSession(
      host as NativeSessionClient,
      'owner',
      Methods.NATIVE_SESSION_CREATE,
      { runner: 'codex', cwd: fixture.cwd, ...params },
    )) as { session: NativeSessionInfo };
    const started = JSON.parse(readFileSync(join(fixture.cwd, 'native-start.json'), 'utf8')) as {
      params: { developerInstructions?: string };
    };
    const instructions = started.params.developerInstructions ?? '';
    assert.ok(instructions, 'a chat gets at least the skills hint');
    assert.equal(
      result.session.instructions?.systemPrompt,
      instructions,
      'the session records exactly what the runner got',
    );
    return { session: result.session, ruled: instructions.includes(OBSERVABLE_WORK_RULE) };
  };
  try {
    const plain = await create({});
    assert.equal(plain.ruled, false);
    assert.equal(plain.session.observableWorkGuidance, undefined);
    await manager.close('owner', plain.session.id);

    const lane = await create({ observableWork: true });
    assert.equal(lane.ruled, true);
    assert.equal(lane.session.observableWorkGuidance, true);
    await manager.close('owner', lane.session.id);

    const resumeSessionId = lane.session.nativeSessionId;
    const resumed = await create({ resumeSessionId });
    assert.equal(resumed.ruled, true);
    await manager.close('owner', lane.session.id);
    const dropped = await create({ resumeSessionId, observableWork: false });
    assert.equal(dropped.ruled, false);
    assert.equal(dropped.session.observableWorkGuidance, undefined);

    const storeAt = (root: string) => workStoreId({ OBSERVABLE_WORK_ROOT: root });
    const { id, observableWorkStore } = dropped.session;
    assert.equal(id, lane.session.id);
    assert.equal(observableWorkStore, storeAt(sessionWorkRoot(id)), 'a resume keeps the root');
    assert.notEqual(plain.session.observableWorkStore, observableWorkStore);
    await manager.close('owner', id);
    const elsewhere = await create({ env: { XDG_STATE_HOME: '/own/state' } });
    assert.equal(
      elsewhere.session.observableWorkStore,
      storeAt(sessionWorkRoot(elsewhere.session.id)),
      'the root stays where this host looks for it',
    );
    const chosen = await create({ env: { OBSERVABLE_WORK_ROOT: '/units' } });
    assert.equal(chosen.session.observableWorkStore, storeAt('/units'));

    await assert.rejects(create({ observableWork: 'yes' }), { code: 'INVALID_PARAMS' });
  } finally {
    for (const live of manager.list('owner')) await manager.close('owner', live.id);
    fixture.restore();
    if (inherited === undefined) delete process.env.OBSERVABLE_WORK_ROOT;
    else process.env.OBSERVABLE_WORK_ROOT = inherited;
  }
});
