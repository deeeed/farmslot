import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { setup } from './work.test-support.js';

const AUTHOR = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@example.com',
  '-c',
  'commit.gpgsign=false',
];

describe('farmslot work prove and wait', () => {
  it('asks, waits for the reply, proves with a command and passes verify --require-pass', async (t) => {
    const { checkout, git, work } = setup(t);
    git(...AUTHOR, 'commit', '-q', '--allow-empty', '-m', 'first');
    const created = await work(['init', '--title', 'Ship it', '--total', '2']);
    const { id } = created.data.snapshot;
    await work(['step', id, '--if-seq', '1', '--done', '1']);
    const asked = await work([
      'put',
      id,
      '--if-seq',
      '2',
      '--ask',
      'Ship?',
      '--choice',
      'yes=Yes',
      '--choice',
      'no=No',
    ]);
    // The owner waits; whoever answers gets the reply command.
    assert.equal(asked.data.next, `farmslot work wait ${id}`);
    assert.equal(asked.data.replyCommand, `farmslot work reply ${id} --if-seq 3 <choice>`);
    const waiting = work(['wait', id, '--timeout', '20']);
    const replied = await work(['reply', id, '--if-seq', '3', 'yes']);
    assert.equal(replied.code, 0);
    const waited = await waiting;
    assert.deepEqual([waited.code, waited.data.outcome], [0, 'replied']);
    assert.equal(waited.data.next, `farmslot work resolve ${id} --if-seq 4 accept running`);
    await work(waited.data.next.split(' ').slice(2));
    writeFileSync(path.join(checkout, 'report.txt'), 'all green\n');
    const proved = await work([
      'prove',
      id,
      '--if-seq',
      '5',
      '--attach',
      'report.txt',
      '--',
      'sh',
      '-c',
      'echo checked',
    ]);
    assert.deepEqual([proved.code, proved.data.passed], [0, true]);
    assert.equal(proved.data.verifyCommand, `farmslot work verify ${id} --require-pass`);
    const [verified, checked] = await Promise.all([
      work(['verify', id, '--require-pass']),
      work(['check', id]),
    ]);
    assert.deepEqual(
      [
        verified.code,
        verified.data.summary,
        verified.data.outcomeSource,
        verified.data.target?.source,
      ],
      [0, 'verified, passed', 'cli-command-capture', 'current-checkout'],
    );
    assert.equal(checked.code, 0);
    const done = await work(['put', id, '--if-seq', '6', '--state', 'done']);
    assert.equal(done.data.next, `farmslot work verify ${id} --require-pass`);
    // Nothing was written into the checkout.
    assert.deepEqual(readdirSync(checkout).sort(), ['.git', 'report.txt']);
  });

  it('a failed command, a changed blob and a timeout never read as a pass', async (t) => {
    const { home, git, work } = setup(t);
    git(...AUTHOR, 'commit', '-q', '--allow-empty', '-m', 'first');
    const [failing, asking] = await Promise.all([
      work(['init', '--title', 'Failing']),
      work(['init', '--title', 'Open', '--ask', 'Go?', '--choice', 'a=A', '--choice', 'b=B']),
    ]);
    const { id } = failing.data.snapshot;
    const [failed, timedOut] = await Promise.all([
      work(['prove', id, '--if-seq', '1', '--', 'sh', '-c', 'echo boom; exit 3']),
      work(['wait', asking.data.snapshot.id, '--timeout', '0.2']),
    ]);
    assert.deepEqual([failed.code, failed.data.passed], [1, false]);
    assert.deepEqual(
      [timedOut.code, timedOut.exitCode, timedOut.status, timedOut.error.code],
      [6, 6, 'error', 'WORK_TIMEOUT'],
    );
    assert.equal(
      timedOut.error.userAction,
      `farmslot work wait ${asking.data.snapshot.id} --timeout <seconds>`,
    );
    const verified = await work(['verify', id, '--require-pass']);
    assert.deepEqual([verified.code, verified.data.executionOutcome], [1, 'failed']);
    const state = path.join(home, 'state', 'observable-work', 'v1');
    const [key] = readdirSync(state);
    const blobs = path.join(state, key!, id, 'evidence', 'blobs', 'sha256');
    const blob = path.join(blobs, readdirSync(blobs)[0]!);
    const bytes = readFileSync(blob);
    bytes[0] = bytes[0]! ^ 1;
    writeFileSync(blob, bytes);
    // An empty explicit target is a mistake, never a fallback to the current checkout.
    const empty = await work([
      'verify',
      id,
      '--repo',
      'acme/widgets',
      '--head',
      '',
      '--require-pass',
    ]);
    assert.equal(empty.code, 2);
    const tampered = await work(['verify', id, '--require-pass']);
    assert.deepEqual([tampered.code, tampered.data.byteIntegrity], [1, 'mismatch']);
  });

  it("runs the command with the caller's TSX settings, never this CLI's own", async (t) => {
    const { home, git, work } = setup(t);
    git(...AUTHOR, 'commit', '-q', '--allow-empty', '-m', 'first');
    const prove = async (name: string, extraEnv: NodeJS.ProcessEnv) => {
      const { id } = (await work(['init', '--title', name])).data.snapshot;
      const seen = path.join(home, `${name}.json`);
      const names = ['TSX_TSCONFIG_PATH', 'TSX_DISABLE_CACHE'];
      const script = `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(${JSON.stringify(names)}.map((name) => process.env[name] ?? null)))`;
      const { code } = await work(
        ['prove', id, '--if-seq', '1', '--check', 'env', '--', process.execPath, '-e', script],
        { extraEnv },
      );
      assert.equal(code, 0);
      return JSON.parse(readFileSync(seen, 'utf8')) as unknown;
    };
    const [unset, own] = await Promise.all([
      prove('unset', { TSX_TSCONFIG_PATH: undefined, TSX_DISABLE_CACHE: undefined }),
      prove('own', { TSX_TSCONFIG_PATH: 'tests/tsconfig.json', TSX_DISABLE_CACHE: undefined }),
    ]);
    assert.deepEqual(unset, [null, null]);
    assert.deepEqual(own, ['tests/tsconfig.json', null]);
  });
});
