import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  canonicalEvidenceBundleJson,
  evidenceBundleId,
  type EvidenceReviewBundle,
} from '@farmslot/protocol';

import { inProcess, setup } from './work.test-support.js';

const FORMAT = 'io.farmslot.evidence-review-bundle.v1';
const REPO = 'pebble-labs/pebblenote';
const HEAD = '2'.repeat(40);
const DIGEST = `sha256:${'a'.repeat(64)}`;
const CHOICES = ['--choice', 'keep=Keep it', '--choice', 'drop=Drop it'];

/** One passing evidence bundle on disk, with the blob a case can damage. */
function evidence(store: string) {
  const image = Buffer.from('not really a picture');
  const sha256 = createHash('sha256').update(image).digest('hex');
  const bundle: EvidenceReviewBundle = {
    schema: 'farmslot-evidence-review-bundle-v1',
    task: { initialAsk: 'Show a banner.' },
    repo: { name: REPO, baseSha: '1'.repeat(40), headSha: HEAD },
    run: {
      id: 'run-1',
      recipe: 'Banner',
      endedAt: '2026-12-18T16:42:00.000Z',
      producer: 'test 1.0.0',
    },
    criteria: [
      {
        id: 'AC-1',
        text: 'A banner appears.',
        registration: 'registered',
        verdict: 'proven',
        cases: [
          {
            id: 'web',
            label: 'web',
            verdict: 'proven',
            expectations: [{ text: 'See it.', ok: true, traceIndex: 0 }],
            stills: [{ sha256, mediaType: 'image/webp', bytes: image.length }],
          },
        ],
        counts: { proven: 1, failed: 0, missing: 0, scopeReview: 0 },
      },
    ],
    story: [],
    policy: { mode: 'stills', tier: 'org' },
    redaction: { scrubber: 'test', version: 1 },
  };
  const digest = evidenceBundleId(bundle);
  const manifest = path.join(store, 'bundles', digest.slice('sha256:'.length), 'bundle.json');
  const blob = path.join(store, 'blobs', 'sha256', sha256);
  const runResult = path.join(store, 'run.json');
  mkdirSync(path.dirname(manifest), { recursive: true });
  mkdirSync(path.dirname(blob), { recursive: true });
  writeFileSync(manifest, canonicalEvidenceBundleJson(bundle));
  writeFileSync(blob, image);
  writeFileSync(
    runResult,
    JSON.stringify({ digest, runId: 'run-1', repo: REPO, headSha: HEAD, runPassed: true }),
  );
  return { digest, blob, sha256, runResult };
}

describe('farmslot work ergonomics', () => {
  it('canary: the real CLI checks, asks, verifies and teaches', async (t) => {
    const { home, work } = setup(t);
    const root = path.join(home, 'units');
    const store = path.join(home, 'evidence');
    const { digest, blob, sha256, runResult } = evidence(store);
    const proof = ['--proof', digest, '--proof-format', FORMAT];
    const [proven, plain] = await Promise.all([
      work(['init', '--title', 'Proven', ...proof, '--root', root]),
      work(['init', '--title', 'Plain', '--root', root]),
    ]);
    const { id } = proven.data.snapshot;
    const open = plain.data.snapshot.id;
    const at = ['--if-seq', '1', '--root', root];
    const trusted = ['--store', store, '--repo', REPO, '--head', HEAD, '--run-result', runResult];
    const verify = ['verify', id, ...trusted, '--require-pass', '--root', root];
    const [byId, byFile, passed, noFormat, noReview] = await Promise.all([
      work(['check', id, '--root', root]),
      work(['check', './work.json'], { cwd: path.join(root, id) }),
      work(verify),
      work(['put', open, '--proof', digest, ...at]),
      work(['put', open, '--revision', HEAD, ...at]),
    ]);
    assert.deepEqual([byId.code, byId.data.snapshot.id], [0, id]);
    assert.deepEqual([byFile.code, byFile.data.snapshot.id], [0, id]);
    assert.deepEqual([passed.code, passed.data.verifiedPass], [0, true]);
    const put = `farmslot work put ${open} --if-seq 1`;
    assert.deepEqual(
      [noFormat.code, noFormat.error.userAction],
      [2, `${put} --proof ${digest} --proof-format <name> --root ${root}`],
    );
    assert.deepEqual(
      [noReview.code, noReview.error.userAction],
      [2, `${put} --review <ref> --revision ${HEAD} --root ${root}`],
    );

    appendFileSync(blob, 'x');
    const [asked, tampered] = await Promise.all([
      work(['put', open, '--ask', 'Keep it?', ...CHOICES, ...at]),
      work(verify),
    ]);
    assert.equal(asked.data.next, `farmslot work read ${open} --root ${root}`);
    assert.equal(
      asked.data.replyCommand,
      `farmslot work reply ${open} --if-seq 2 <choice> --root ${root}`,
    );
    assert.deepEqual(
      [tampered.code, tampered.exitCode, tampered.status, tampered.data.verifiedPass],
      [1, 1, 'ok', false],
    );
    assert.deepEqual(tampered.data.reasons, [`blob ${sha256} is larger than 20 bytes`]);
    assert.ok(!JSON.stringify(tampered).includes(home));
  });

  it('check takes a unit id from the selected root, or any other text as a path', async (t) => {
    const { home, work } = inProcess(t);
    const { id } = (await work(['init', '--title', 'Here'])).data.snapshot;
    assert.equal((await work(['check', id])).data.snapshot.id, id);
    const file = path.join(home, 'root', id, 'work.json');
    assert.equal((await work(['check', file])).data.snapshot.id, id);
    const other = path.join(home, 'other');
    mkdirSync(other);
    const absent = await work(['check', id, '--root', other]);
    assert.equal(absent.code, 2);
    assert.equal(
      absent.error.userAction,
      `farmslot work check <id> --root ${other} (or name a file: farmslot work check ./work.json)`,
    );
  });

  it('verify exits 1 only when a pass is required and not established', async (t) => {
    const { home, work } = inProcess(t);
    const { digest, blob, sha256, runResult } = evidence(home);
    const proof = ['--proof', digest, '--proof-format', FORMAT];
    const { id } = (await work(['init', '--title', 'Proven', ...proof])).data.snapshot;
    const full = ['verify', id, '--store', home, '--repo', REPO, '--head', HEAD];
    const trusted = [...full, '--run-result', runResult];
    const codes = async (args: string[]) => [
      (await work(args)).code,
      (await work([...args, '--require-pass'])).code,
    ];
    assert.deepEqual(await codes(trusted), [0, 0]);
    assert.deepEqual(await codes(full), [0, 1]);
    rmSync(blob);
    assert.deepEqual(await codes(trusted), [0, 1]);
    mkdirSync(blob);
    const notFile = await work(trusted);
    assert.deepEqual(notFile.data.reasons, [`blob ${sha256} is not a regular file`]);
    const noHead = await work(['verify', id, '--store', home, '--repo', REPO]);
    assert.equal(
      noHead.error.userAction,
      `farmslot work verify ${id} --store ${home} --repo ${REPO} --head <sha>`,
    );
    // The same names stay out of the error for a run result the reader typed as a relative path.
    const missing = await work([...full, '--run-result', './absent.json']);
    assert.equal(missing.error.message, './absent.json does not exist');
  });

  it('next is for the owner, and the reply command is for someone else', async (t) => {
    const { work } = inProcess(t);
    const asked = await work(['init', '--title', 'Choose', '--ask', 'Keep it?', ...CHOICES]);
    const { id } = asked.data.snapshot;
    const read = await work(asked.data.next.split(' ').slice(2));
    for (const { data } of [asked, read]) {
      assert.equal(data.next, `farmslot work read ${id}`);
      assert.equal(data.replyCommand, `farmslot work reply ${id} --if-seq 1 <choice>`);
    }
    const replied = await work(['reply', id, 'keep', '--if-seq', '1']);
    assert.equal(replied.data.replyCommand, undefined);
    const closed = await work(['resolve', id, '--if-seq', '2', 'accept', 'done']);
    assert.equal(closed.data.next, `farmslot work read ${id}`);
    const proof = ['--proof', DIGEST, '--proof-format', FORMAT];
    const done = await work(['init', '--title', 'Proven', '--state', 'done', ...proof]);
    assert.equal(
      done.data.next,
      `farmslot work verify ${done.data.snapshot.id} --store <evidence-dir> --repo <owner/name> --head <sha> --run-result <file> --require-pass`,
    );
  });

  it('a mistake prints the same command with its own fix, and no invented report', async (t) => {
    const { work } = inProcess(t);
    const { id } = (await work(['init', '--title', 'Teach', '--total', '2'])).data.snapshot;
    const put = `farmslot work put ${id} --if-seq 1`;
    const cases: [string[], string][] = [
      [
        ['--note', "It's on", '--checks', 'passing'],
        `--note 'It'\\''s on' --review <ref> --checks passing`,
      ],
      [['--choice', 'a=A'], '--ask "<question>" --choice <key=label> --choice <key=label>'],
      [CHOICES, `--ask "<question>" --choice 'keep=Keep it' --choice 'drop=Drop it'`],
      [['--ask', 'q'], '--ask q --choice <key=label> --choice <key=label>'],
      [
        ['--ask', 'Which?', '--choice', 'a'],
        `--ask 'Which?' --choice <key=label> --choice <key=label>`,
      ],
      [['--change', '1,2,x'], '--change <added,removed,files>'],
      [['--cost', 'free'], '--cost <usd>'],
      [
        ['--choice', 'a=A', '--choice', 'a=B'],
        '--ask "<question>" --choice <key=label> --choice <key=label>',
      ],
      [['--change', '9007199254740992,1,2'], '--change <added,removed,files>'],
      [['--note=--timeout', '--state', 'paused'], '--note=--timeout --state <state>'],
      [['--done', '3'], '--done <n> --total <n>'],
      [['--done', '3', '--total', '2'], '--done <n> --total <n>'],
    ];
    for (const [flags, rest] of cases) {
      const { code, error } = await work(['put', id, '--if-seq', '1', ...flags]);
      assert.deepEqual([code, error.userAction], [2, `${put} ${rest}`]);
    }
    await work(['step', id, '--if-seq', '1', '--done', '2']);
    const bare = (await work(['init', '--title', 'No plan'])).data.snapshot.id;
    const others: [string[], string][] = [
      // Finished steps stay finished: the total is the mistake.
      [['step', id, '--if-seq', '2', '--total', '1'], `step ${id} --if-seq 2 --total <n>`],
      [['step', id, '--if-seq', '2'], `step ${id} --if-seq 2 --done <n>`],
      [['step', bare, '--if-seq', '1'], `step ${bare} --if-seq 1 --done <n> --total <n>`],
      // The revision is the caller's to name, and zsh would expand a bare =git.
      [['put', id, '--note', '=git'], `put ${id} --if-seq <seq> --note '=git'`],
      [
        ['check', '--root', '/units'],
        'check <id> --root /units (or name a file: farmslot work check ./work.json)',
      ],
    ];
    for (const [args, action] of others) {
      const { code, error } = await work(args);
      assert.deepEqual([code, error.userAction], [2, `farmslot work ${action}`]);
    }
    const nowhere = await work(['read', id, '--root', '/no-such-observable-work']);
    assert.equal(nowhere.error.userAction, 'farmslot work read --root <absolute-dir>');
    const badDigest = ['--proof', 'sha256:short', '--proof-format', FORMAT];
    const invalid = await work(['put', id, '--if-seq', '2', ...badDigest]);
    assert.deepEqual([invalid.code, invalid.error.userAction], [2, 'farmslot work put --help']);
    const unknown = await work(['put', '0'.repeat(32), '--if-seq', '1', '--note', 'x']);
    assert.deepEqual([unknown.code, unknown.error.userAction], [2, 'farmslot work read']);
  });
});
