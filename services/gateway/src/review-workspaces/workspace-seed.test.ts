import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import type { PoolConfig } from '@farmslot/protocol';

import { workspaceGitFixture as fixture } from './workspace-git.test-support.js';
import { REVIEW_WORKSPACE_SCRIPT } from './workspace-node.js';
import { REVIEW_WORKSPACE_SEED_SCRIPT } from './workspace-node-seed.js';
import {
  collectReviewWorkspaceSeedRepositories,
  selectSeedRepositoriesFromPools,
} from './workspace-seed.js';

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function recordedPhases(root: string): string[] {
  const operationsDir = path.join(root, 'operations');
  if (!existsSync(operationsDir)) return [];
  const phases: string[] = [];
  for (const opId of readdirSync(operationsDir)) {
    const commandsDir = path.join(operationsDir, opId, 'commands');
    if (!existsSync(commandsDir)) continue;
    for (const cmdId of readdirSync(commandsDir)) {
      const requestPath = path.join(commandsDir, cmdId, 'request.json');
      if (!existsSync(requestPath)) continue;
      const request = JSON.parse(readFileSync(requestPath, 'utf8')) as { phase?: string };
      if (request.phase) phases.push(request.phase);
    }
  }
  return phases;
}

test('cold bare cache seeds from a matching local repo, negotiates delta, and creates no alternates', (t) => {
  const f = fixture(t);
  // Clone the upstream repo at baseSha to simulate an existing local slot checkout on the same host.
  const localSeed = path.join(f.directory, 'slot-checkout');
  execFileSync('git', ['clone', '--quiet', f.source, localSeed], { stdio: 'ignore' });
  gitIn(localSeed, 'checkout', '--quiet', f.identity.baseSha);
  // Add an unpushed local commit on the slot checkout to verify parent negotiation still works.
  writeFileSync(path.join(localSeed, 'local-wip.txt'), 'unpushed slot work\n');
  gitIn(localSeed, 'add', '.');
  gitIn(
    localSeed,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-m',
    'local wip',
  );

  // Add a fresh commit on upstream so origin fetch must fetch only the small delta on top of baseSha.
  writeFileSync(path.join(f.source, 'delta.txt'), 'pr delta\n');
  gitIn(f.source, 'add', '.');
  gitIn(
    f.source,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-m',
    'pr delta',
  );
  const deltaHeadSha = gitIn(f.source, 'rev-parse', 'HEAD');

  const traceFile = path.join(f.directory, 'git-trace-packet.log');
  const run = spawnSync(
    process.execPath,
    [
      '-e',
      REVIEW_WORKSPACE_SCRIPT,
      JSON.stringify({
        root: f.root,
        identity: { ...f.identity, headSha: deltaHeadSha },
        action: 'allocate',
        seedRepositories: [localSeed],
      }),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, GIT_TRACE_PACKET: traceFile },
    },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { state: 'ready' });

  // Verify seed-cache ran and negotiated have <baseSha> with origin.
  assert.ok(recordedPhases(f.root).includes('seed-cache'));
  assert.match(readFileSync(traceFile, 'utf8'), new RegExp(`have ${f.identity.baseSha}`));

  // Bare mirror must remain completely self-contained (no alternates, no leftover seed ref).
  assert.equal(existsSync(path.join(f.cache, 'objects', 'info', 'alternates')), false);
  assert.equal(
    execFileSync('git', ['--git-dir', f.cache, 'for-each-ref', 'refs/farmslot/seed'], {
      encoding: 'utf8',
    }).trim(),
    '',
  );

  // Removing the local seed checkout must never break the bare mirror or future checkouts.
  rmSync(localSeed, { recursive: true, force: true });
  execFileSync('git', ['--git-dir', f.cache, 'fsck', '--full'], { stdio: 'ignore' });
  const checkout = path.join(f.workspace, 'source');
  assert.equal(readFileSync(path.join(checkout, 'delta.txt'), 'utf8'), 'pr delta\n');

  // A subsequent allocation against the warm bare cache skips local seeding completely.
  const second = f.execute(
    'allocate',
    { workspaceId: randomUUID(), runId: 'second-run', headSha: deltaHeadSha },
    false,
    { seedRepositories: [localSeed] },
  );
  assert.deepEqual(second, { state: 'ready' });
  assert.equal(recordedPhases(f.root).filter((phase) => phase === 'seed-cache').length, 1);
});

test('mismatched origin candidate is skipped and never contaminates the bare cache', (t) => {
  const f = fixture(t);
  const foreign = path.join(f.directory, 'foreign-repo');
  mkdirSync(foreign);
  gitIn(foreign, 'init');
  gitIn(foreign, 'remote', 'add', 'origin', 'https://github.com/other-org/unrelated.git');
  writeFileSync(path.join(foreign, 'secret.txt'), 'foreign content\n');
  gitIn(foreign, 'add', '.');
  gitIn(
    foreign,
    '-c',
    'user.name=Foreign',
    '-c',
    'user.email=foreign@example.test',
    'commit',
    '-m',
    'foreign commit',
  );
  const foreignSha = gitIn(foreign, 'rev-parse', 'HEAD');

  const receipt = f.execute('allocate', {}, false, { seedRepositories: [foreign] });
  assert.deepEqual(receipt, { state: 'ready' });
  assert.equal(recordedPhases(f.root).includes('seed-cache'), false);

  const probe = spawnSync('git', ['--git-dir', f.cache, 'cat-file', '-e', foreignSha], {
    stdio: 'ignore',
  });
  assert.notEqual(probe.status, 0, 'foreign commit must not exist in the bare cache');
});

test('missing, corrupt, and unborn candidates fall back cleanly to normal origin fetch', (t) => {
  const f = fixture(t);
  const missing = path.join(f.directory, 'does-not-exist');
  const corrupt = path.join(f.directory, 'corrupt-worktree');
  mkdirSync(corrupt);
  writeFileSync(path.join(corrupt, '.git'), 'gitdir: /nonexistent/broken/gitdir\n');

  const unborn = path.join(f.directory, 'unborn-repo');
  mkdirSync(unborn);
  gitIn(unborn, 'init');
  gitIn(unborn, 'remote', 'add', 'origin', f.source);

  const receipt = f.execute('allocate', {}, false, {
    seedRepositories: ['relative/path', missing, corrupt, unborn],
  });
  assert.deepEqual(receipt, { state: 'ready' });
  assert.equal(readFileSync(path.join(f.workspace, 'source', 'source.txt'), 'utf8'), 'head\n');
});

test('sameRepositoryOrigin matches SSH, HTTPS, and local SSH host aliases safely', () => {
  const check = (candidateOrigin: string, targetUrl: string): boolean => {
    const out = execFileSync(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs'); const path = require('node:path');\n${REVIEW_WORKSPACE_SEED_SCRIPT}\nprocess.stdout.write(JSON.stringify(sameRepositoryOrigin(process.argv[1], process.argv[2])));`,
        candidateOrigin,
        targetUrl,
      ],
      { encoding: 'utf8' },
    );
    return JSON.parse(out) as boolean;
  };

  assert.equal(check('git@github.com:org/repo.git', 'https://github.com/org/repo.git'), true);
  assert.equal(check('git@github.com:Org/Repo', 'https://github.com/org/repo.git/'), true);
  assert.equal(check('ssh://git@github.com:22/org/repo.git', 'https://github.com/org/repo'), true);
  assert.equal(
    check('git@github.com-personal:org/repo.git', 'https://github.com/org/repo.git'),
    true,
  );
  assert.equal(
    check('git@gitlab.example.com:group/sub/repo.git', 'https://gitlab.example.com/group/sub/repo'),
    true,
  );
  assert.equal(
    check('git@github.com:org/other-repo.git', 'https://github.com/org/repo.git'),
    false,
  );
  assert.equal(check('https://gitlab.com/org/repo.git', 'https://github.com/org/repo.git'), false);
  assert.equal(
    check('https://github.com-evil.example.com/org/repo.git', 'https://github.com/org/repo.git'),
    false,
  );
});

test('selectSeedRepositoriesFromPools filters, expands, deduplicates, and tolerates loader errors', async () => {
  const pools: PoolConfig[] = [
    {
      machine: 'worker-a',
      project: 'demo',
      platform: 'node',
      os: 'darwin',
      host: '10.0.0.2',
      sshUser: 'alice',
      slots: [
        {
          id: 's1',
          enabled: false,
          mode: 'disabled',
          project: 'demo',
          repo: '/opt/repos/demo-disabled/',
          session: 's1',
        },
        {
          id: 's2',
          enabled: true,
          mode: 'dispatch',
          project: 'demo',
          repo: '~/dev/demo',
          session: 's2',
        },
        {
          id: 's3',
          enabled: true,
          mode: 'dispatch',
          project: 'demo',
          repo: '/Users/alice/dev/demo/',
          session: 's3',
        },
        {
          id: 's4',
          enabled: true,
          mode: 'dispatch',
          project: 'demo',
          repo: './relative/repo',
          session: 's4',
        },
        {
          id: 's5',
          enabled: true,
          mode: 'dispatch',
          project: 'other-project',
          repo: '/Users/alice/dev/other',
          session: 's5',
        },
      ],
    },
    {
      machine: 'worker-b',
      project: 'demo',
      platform: 'node',
      os: 'linux',
      host: '10.0.0.3',
      sshUser: 'bob',
      slots: [
        {
          id: 's6',
          enabled: true,
          mode: 'dispatch',
          project: 'demo',
          repo: '/home/bob/dev/demo',
          session: 's6',
        },
      ],
    },
  ];

  assert.deepEqual(selectSeedRepositoriesFromPools(pools, 'worker-a', 'demo'), [
    '/Users/alice/dev/demo',
    '/opt/repos/demo-disabled',
  ]);

  const fallback = await collectReviewWorkspaceSeedRepositories(
    'worker-a',
    'demo',
    pools[0],
    async () => {
      throw new Error('pool read failed');
    },
  );
  assert.deepEqual(fallback, ['/Users/alice/dev/demo', '/opt/repos/demo-disabled']);
});
