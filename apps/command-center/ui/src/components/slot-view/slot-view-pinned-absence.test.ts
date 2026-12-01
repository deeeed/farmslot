import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';
import { installFakeGateway } from '../../testing/fake-gateway.js';
import type { WorkspaceReads } from '../workspace/workspace-reads.js';

import type { autoPinSlotViewTaskFolder } from './slot-view-pinned-effects.js';

function fixture(reads: WorkspaceReads): Parameters<typeof autoPinSlotViewTaskFolder>[0] {
  return {
    slotId: 'slot',
    _linkedRun: null,
    _slot: null,
    _shouldShowTaskUI: () => true,
    _agentContexts: () => [
      {
        id: 'dev',
        role: 'dev',
        label: 'Worker',
        status: 'working',
        runId: 'run',
        slotId: 'slot',
        taskFile: 'projects/proof/tasks/test/TASK.md',
      },
    ],
    _autoPinProbedFor: '',
    _pinnedFolder: '',
    _wsError: '',
    _workspaceReads: reads,
    _saveLayout() {},
    _loadPinnedEntries: async () => {},
  };
}

test('a cancelled task-folder probe cannot paint an error in the replacement workspace', async (t) => {
  installFakeGateway(t);
  const { WorkspaceReads } = await import('../workspace/workspace-reads.js');
  const { autoPinSlotViewTaskFolder } = await import('./slot-view-pinned-effects.js');
  const view = fixture(new WorkspaceReads(new FakeControllerHost()));
  let rejectOld!: (error: Error) => void;
  t.mock.method(
    view._workspaceReads,
    'read',
    () =>
      new Promise<never>((_resolve, reject) => {
        rejectOld = reject;
      }),
  );
  const pending = autoPinSlotViewTaskFolder(view);
  view._workspaceReads.clear();
  rejectOld(new Error('Workspace read superseded'));
  await pending;
  assert.equal(view._wsError, '');
  assert.equal(view._pinnedFolder, '');
  assert.equal(view._autoPinProbedFor, '');
});

test('a current task-folder read failure still surfaces', async (t) => {
  installFakeGateway(t);
  const { WorkspaceReads } = await import('../workspace/workspace-reads.js');
  const { autoPinSlotViewTaskFolder } = await import('./slot-view-pinned-effects.js');
  const view = fixture(new WorkspaceReads(new FakeControllerHost()));
  t.mock.method(view._workspaceReads, 'read', () =>
    Promise.reject(new Error('EACCES: permission denied')),
  );
  await autoPinSlotViewTaskFolder(view);
  assert.match(view._wsError, /EACCES/);
});

test('a same-workspace superseded probe cannot cancel its replacement or paint an error', async (t) => {
  installFakeGateway(t);
  const { WorkspaceReads, WorkspaceReadCancelledError } =
    await import('../workspace/workspace-reads.js');
  const { autoPinSlotViewTaskFolder } = await import('./slot-view-pinned-effects.js');
  const view = fixture(new WorkspaceReads(new FakeControllerHost()));
  t.mock.method(view._workspaceReads, 'read', () =>
    Promise.reject(new WorkspaceReadCancelledError()),
  );
  const drop = t.mock.method(view._workspaceReads, 'drop');
  await autoPinSlotViewTaskFolder(view);
  assert.equal(view._wsError, '');
  assert.equal(drop.mock.callCount(), 0, 'The replacing probe still owns its query');
});

test('an expected read absence during task-folder probing stays neutral and pins when probe recovers', async (t) => {
  installFakeGateway(t);
  const { WorkspaceReads, WorkspaceReadUnavailableError } =
    await import('../workspace/workspace-reads.js');
  const { autoPinSlotViewTaskFolder } = await import('./slot-view-pinned-effects.js');
  const view = fixture(new WorkspaceReads(new FakeControllerHost()));
  const applyByPath = new Map<string, (value: { entries: unknown[] }) => void>();
  t.mock.method(
    view._workspaceReads,
    'read',
    (_method: string, params: { path: string }, apply: (value: { entries: unknown[] }) => void) => {
      applyByPath.set(params.path, apply);
      return Promise.reject(
        new WorkspaceReadUnavailableError('The local file watches are still arming.'),
      );
    },
  );
  const drop = t.mock.method(view._workspaceReads, 'drop');
  let saved = 0;
  let loaded = 0;
  view._saveLayout = () => saved++;
  view._loadPinnedEntries = async () => {
    loaded++;
  };
  await autoPinSlotViewTaskFolder(view);
  assert.equal(view._wsError, '');
  assert.equal(view._pinnedFolder, '');
  assert.equal(drop.mock.callCount(), 0, 'Unavailable probes stay subscribed for recovery');

  const [firstPath, applyFirst] = [...applyByPath.entries()][0];
  applyFirst({ entries: [{ name: 'TASK.md', path: `${firstPath}/TASK.md`, type: 'file' }] });
  assert.equal(view._pinnedFolder, firstPath);
  assert.equal(saved, 1);
  assert.equal(loaded, 1);
  assert.equal(
    drop.mock.callCount(),
    applyByPath.size - 1,
    'Sibling unavailable probes are dropped once one candidate recovers',
  );
});

test('synchronous probe callbacks do not double-load and a late-settling probe retires when an earlier probe already won', async (t) => {
  installFakeGateway(t);
  const { WorkspaceReads, WorkspaceReadUnavailableError } =
    await import('../workspace/workspace-reads.js');
  const { autoPinSlotViewTaskFolder } = await import('./slot-view-pinned-effects.js');
  const view = fixture(new WorkspaceReads(new FakeControllerHost()));
  let applyFirst!: (value: { entries: unknown[] }) => void;
  let resolveSecond!: (value: { entries: unknown[] }) => void;
  let calls = 0;
  t.mock.method(
    view._workspaceReads,
    'read',
    (_method: string, params: { path: string }, apply: (value: { entries: unknown[] }) => void) => {
      calls++;
      if (calls === 1) {
        applyFirst = apply;
        return Promise.reject(
          new WorkspaceReadUnavailableError('The local file watches are still arming.'),
        );
      }
      return new Promise((resolve) => {
        resolveSecond = (value) => {
          apply(value);
          resolve(value);
        };
      });
    },
  );
  const drop = t.mock.method(view._workspaceReads, 'drop');
  let loaded = 0;
  view._loadPinnedEntries = async () => {
    loaded++;
  };
  const probing = autoPinSlotViewTaskFolder(view);
  while (!resolveSecond) await new Promise<void>((resolve) => setImmediate(resolve));

  // Candidate 1 recovers while candidate 2 is still awaiting.
  applyFirst({ entries: [{ name: 'TASK.md', path: 'projects/proof/tasks/test/TASK.md' }] });
  const winner = view._pinnedFolder;
  assert.ok(winner);
  assert.equal(loaded, 1);

  // Candidate 2 then resolves; it must drop itself and leave the winner untouched.
  resolveSecond({ entries: [{ name: 'OTHER.md', path: 'other/OTHER.md' }] });
  await probing;
  assert.equal(view._pinnedFolder, winner);
  assert.equal(loaded, 1);
  assert.equal(drop.mock.callCount(), 1);
});
