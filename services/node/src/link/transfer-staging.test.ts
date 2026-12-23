import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import type {
  NodeLinkAuthority,
  NodeLinkCommand,
  NodeLinkOperationRequest,
} from '@farmslot/protocol';

import { NodeLinkExecutor } from './executor.js';
import {
  beginTransfer,
  commitTransfer,
  writeTransferFiles,
  writeTransferRange,
} from './file-transfer.js';

const PAYLOAD = '.node-link-staging/transfer/payload';
const DESTINATION = 'tasks/task/report.md';
const content = 'transferred report';
const encoded = Buffer.from(content).toString('base64');

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  );
const status = (cwd: string) => git(cwd, 'status', '--porcelain', '--untracked-files=all');

async function directory(t: TestContext) {
  const created = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-transfer-')));
  t.after(() => rm(created, { recursive: true, force: true }));
  return created;
}

async function checkouts(t: TestContext) {
  const base = await directory(t);
  const main = path.join(base, 'main');
  const worktree = path.join(base, 'worktree');
  await mkdir(main);
  git(main, 'init', '-q');
  await writeFile(path.join(main, '.gitignore'), 'tasks/\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  git(main, 'worktree', 'add', '-q', worktree);
  return { base, main, worktree, worktreeGit: path.join(main, '.git/worktrees/worktree') };
}

/** Real commands through the executor, as a gateway sends them. */
async function node(t: TestContext, root: string) {
  const executor = new NodeLinkExecutor(
    path.join(await directory(t), 'receipts'),
    'fixture',
    { principalId: 'node-fixture', generation: 0 },
    () => true,
  );
  const authority: NodeLinkAuthority = {
    requester: { kind: 'system' },
    executor: { principalId: 'node-fixture', generation: 0 },
    grantId: 'grant',
    approvalId: 'approval',
    approval: 'framework',
  };
  const target = { nodeId: 'fixture', resourceId: 'workspace' };
  const expiresAt = Date.now() + 60_000;
  executor.bind({
    target,
    authority,
    root,
    expiresAt,
    operations: ['file.mkdir', 'file.write-range', 'file.write-files', 'file.commit'],
  });
  let sent = 0;
  return async (request: NodeLinkOperationRequest) => {
    const command: NodeLinkCommand = {
      commandId: `command-${++sent}`,
      target,
      authority,
      expiresAt,
      ...request,
    };
    const receipt = await executor.commands.execute(command);
    if (receipt.state !== 'completed') throw new Error(receipt.error?.message ?? receipt.state);
    return receipt.result;
  };
}

const requests = (root: string) => ({
  mkdir: {
    operation: 'file.mkdir',
    input: { root, relPath: path.dirname(PAYLOAD) },
  } satisfies NodeLinkOperationRequest,
  range: (offset: number, text: string) =>
    ({
      operation: 'file.write-range',
      input: {
        root,
        relPath: PAYLOAD,
        offset,
        content: Buffer.from(text).toString('base64'),
        truncate: offset === 0,
      },
    }) satisfies NodeLinkOperationRequest,
  commit: (createOnly = false) =>
    ({
      operation: 'file.commit',
      input: {
        root,
        stagedRelPath: PAYLOAD,
        destinationRelPath: DESTINATION,
        sha256: createHash('sha256').update(content).digest('hex'),
        size: content.length,
        createOnly,
      },
    }) satisfies NodeLinkOperationRequest,
});

for (const kind of ['main', 'worktree'] as const)
  test(`a staged transfer in a ${kind} checkout is invisible to git status and survives cleanup`, async (t) => {
    const f = await checkouts(t);
    const root = f[kind];
    const send = await node(t, root);
    const request = requests(root);
    await send(request.mkdir);
    await send(request.range(0, content.slice(0, 5)));
    assert.equal(status(root), '');
    await rm(path.join(root, '.node-link-staging'), { recursive: true, force: true });
    git(root, 'clean', '-fdxq');
    await send(request.range(5, content.slice(5)));
    assert.deepEqual(await send(request.commit()), {
      committed: true,
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    assert.equal(await readFile(path.join(root, DESTINATION), 'utf8'), content);
    assert.equal(status(root), '');
    const gitDir = kind === 'main' ? path.join(f.main, '.git') : f.worktreeGit;
    assert.deepEqual(await readdir(path.join(gitDir, 'node-link-staging')), []);
  });

test('a small-file batch in a worktree publishes atomically and leaves nothing staged', async (t) => {
  const f = await checkouts(t);
  const send = await node(t, f.worktree);
  const batch = (text: string, createOnly: boolean) =>
    send({
      operation: 'file.write-files',
      input: {
        root: f.worktree,
        relPath: '.',
        createOnly,
        files: [
          { path: DESTINATION, content: Buffer.from(text).toString('base64'), mode: 0o640 },
          { path: 'tasks/task/second.md', content: encoded },
        ],
      },
    });
  assert.deepEqual(await batch('one', false), { ok: true, count: 2 });
  assert.deepEqual(await batch('two', true), { ok: true, count: 0 });
  // A reader that opened the old file keeps it whole: the new one replaces it by rename.
  const reader = await open(path.join(f.worktree, DESTINATION));
  t.after(() => reader.close());
  assert.deepEqual(await batch('three', false), { ok: true, count: 2 });
  assert.equal(await reader.readFile('utf8'), 'one');
  assert.equal(await readFile(path.join(f.worktree, DESTINATION), 'utf8'), 'three');
  assert.equal(status(f.worktree), '');
  assert.deepEqual(await readdir(path.join(f.worktreeGit, 'node-link-staging')), []);
});

test('a directory without git stages under its own root and publishes', async (t) => {
  const root = await directory(t);
  const send = await node(t, root);
  const request = requests(root);
  await send(request.mkdir);
  await send(request.range(0, content));
  await send(request.commit(true));
  assert.equal(await readFile(path.join(root, DESTINATION), 'utf8'), content);
});

test('a forged .git pointer stages inside the checkout, still hidden from git', async (t) => {
  const f = await checkouts(t);
  const root = path.join(f.base, 'forged');
  await mkdir(root);
  // The named directory belongs to another worktree.
  await writeFile(path.join(root, '.git'), `gitdir: ${f.worktreeGit}\n`);
  const send = await node(t, root);
  await send(requests(root).mkdir);
  await send(requests(root).range(0, content));
  await assert.rejects(readdir(path.join(f.worktreeGit, 'node-link-staging')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(root, PAYLOAD), 'utf8'), content);
  assert.doesNotMatch(status(root), /node-link-staging/);
});

test('a worktree linked by relative paths stages in its git directory', async (t) => {
  const f = await checkouts(t);
  await writeFile(path.join(f.worktree, '.git'), 'gitdir: ../main/.git/worktrees/worktree\n');
  await writeFile(path.join(f.worktreeGit, 'gitdir'), '../../../../worktree/.git\n');
  const send = await node(t, f.worktree);
  await send(requests(f.worktree).mkdir);
  assert.deepEqual(await readdir(path.join(f.worktreeGit, 'node-link-staging')), ['transfer']);
});

test('a submodule and a backlink to another file stage in the checkout, hidden from git', async (t) => {
  const f = await checkouts(t);
  const parent = path.join(f.base, 'parent');
  await mkdir(parent);
  git(parent, 'init', '-q');
  git(parent, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', f.main, 'sub');
  await writeFile(path.join(f.worktree, 'other-file'), 'not the pointer');
  await writeFile(path.join(f.worktreeGit, 'gitdir'), `${f.worktree}/other-file\n`);
  for (const root of [path.join(parent, 'sub'), f.worktree]) {
    const send = await node(t, root);
    await send(requests(root).mkdir);
    await send(requests(root).range(0, content));
    assert.equal(await readFile(path.join(root, PAYLOAD), 'utf8'), content);
    assert.doesNotMatch(status(root), /node-link-staging/);
  }
});

test('staging refuses a symlink planted in the git directory', async (t) => {
  const f = await checkouts(t);
  const outside = path.join(f.base, 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(f.worktreeGit, 'node-link-staging'));
  const send = await node(t, f.worktree);
  await assert.rejects(send(requests(f.worktree).mkdir), /symlink/);
  assert.deepEqual(await readdir(outside), []);
});

test('a transfer an older node began in the checkout finishes after the node upgrades', async (t) => {
  const f = await checkouts(t);
  const send = await node(t, f.worktree);
  const request = requests(f.worktree);
  await mkdir(path.join(f.worktree, path.dirname(PAYLOAD)), { recursive: true });
  await writeFile(path.join(f.worktree, PAYLOAD), content.slice(0, 5));
  await send(request.range(5, content.slice(5)));
  await send(request.commit());
  assert.equal(await readFile(path.join(f.worktree, DESTINATION), 'utf8'), content);
  assert.equal(status(f.worktree), '');
});

test('a node upgraded between mkdir and the first range creates the directory itself', async (t) => {
  const f = await checkouts(t);
  await mkdir(path.join(f.worktree, path.dirname(PAYLOAD)), { recursive: true });
  const send = await node(t, f.worktree);
  await send(requests(f.worktree).range(0, content));
  await send(requests(f.worktree).commit());
  assert.equal(await readFile(path.join(f.worktree, DESTINATION), 'utf8'), content);
});

test('a grant lost while the staged file is synced publishes nothing', async (t) => {
  const root = await directory(t);
  await mkdir(path.join(root, path.dirname(PAYLOAD)), { recursive: true });
  await writeFile(path.join(root, PAYLOAD), content);
  let checks = 0;
  const { input } = requests(root).commit();
  await assert.rejects(
    commitTransfer(input, { root, relPath: PAYLOAD }, () => {
      if (++checks > 1) throw new Error('grant replaced');
    }),
    /grant replaced/,
  );
  await assert.rejects(readFile(path.join(root, DESTINATION)), { code: 'ENOENT' });
});

test('a grant lost at any point of staging stops the next effect', async (t) => {
  const root = await directory(t);
  const place = { root, relPath: PAYLOAD };
  const destination = path.join(root, path.dirname(DESTINATION));
  const expired = path.join(root, '.node-link-staging/expired');
  const loseAt = (check: number) => () => {
    if (--check === 0) throw new Error('grant replaced');
  };
  await mkdir(expired, { recursive: true });
  const old = new Date(Date.now() - 25 * 60 * 60_000);
  await utimes(expired, old, old);
  const transfer = { root, relPath: path.dirname(PAYLOAD) };
  await assert.rejects(beginTransfer(transfer, loseAt(1)), /grant replaced/);
  assert.deepEqual(await readdir(path.dirname(expired)), ['expired']);
  // Directory, activity mark, ignore file, then the bytes.
  for (const check of [1, 2, 3, 4]) {
    const range = requests(root).range(0, content).input;
    await assert.rejects(writeTransferRange(range, place, loseAt(check)), /grant replaced/);
    await assert.rejects(readFile(path.join(root, PAYLOAD)), { code: 'ENOENT' });
  }
  // The batch's fifth check follows the staged bytes.
  const batch = { root, relPath: '.', files: [{ path: DESTINATION, content: encoded }] };
  await assert.rejects(writeTransferFiles(batch, 'command', loseAt(5)), /grant replaced/);
  await assert.rejects(readdir(destination), { code: 'ENOENT' });
});

test('a resumed range keeps an aged transfer from expiring', async (t) => {
  const f = await checkouts(t);
  const send = await node(t, f.worktree);
  const request = requests(f.worktree);
  await send(request.range(0, content.slice(0, 5)));
  const old = new Date(Date.now() - 25 * 60 * 60_000);
  const transfer = path.join(f.worktreeGit, 'node-link-staging/transfer');
  await utimes(transfer, old, old);
  await send(request.range(5, content.slice(5)));
  await send({
    operation: 'file.mkdir',
    input: { root: f.worktree, relPath: '.node-link-staging/other' },
  });
  await send(request.commit());
  assert.equal(await readFile(path.join(f.worktree, DESTINATION), 'utf8'), content);
});

test('a new transfer drops ones abandoned for a day and keeps recent ones', async (t) => {
  const f = await checkouts(t);
  const base = path.join(f.worktreeGit, 'node-link-staging');
  for (const name of ['abandoned', 'recent']) {
    await mkdir(path.join(base, name), { recursive: true });
    await writeFile(path.join(base, name, 'payload'), 'partial');
  }
  const old = new Date(Date.now() - 25 * 60 * 60_000);
  await utimes(path.join(base, 'abandoned'), old, old);
  const send = await node(t, f.worktree);
  await send(requests(f.worktree).mkdir);
  assert.deepEqual((await readdir(base)).sort(), ['recent', 'transfer']);
});
