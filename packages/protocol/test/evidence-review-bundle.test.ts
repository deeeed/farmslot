import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertEvidenceTierAllowed,
  canonicalEvidenceBundleJson,
  evidenceBundleId,
  type EvidenceReviewBundle,
  evidenceReviewBundleIssues,
  privateEvidenceTextIssue,
  redactPrivateOrigins,
  reduceEvidenceVerdict,
  resolveEvidencePublishPolicy,
  validateProjectEvidenceConfig,
} from '../src/index.js';

const still = { sha256: 'a'.repeat(64), mediaType: 'image/webp' as const, bytes: 10 };

function bundle(): EvidenceReviewBundle {
  return {
    schema: 'farmslot-evidence-review-bundle-v1',
    task: { initialAsk: 'Show a banner when a note changed on two devices.' },
    repo: {
      name: 'pebble-labs/pebblenote',
      baseSha: '1'.repeat(40),
      headSha: '2'.repeat(40),
      prNumber: 412,
    },
    run: {
      id: 'run-1',
      recipe: 'Offline conflict',
      endedAt: '2026-12-18T16:42:00.000Z',
      producer: 'test 1.0.0',
    },
    criteria: [
      {
        id: 'AC-1',
        text: 'A banner appears.',
        registration: 'registered',
        verdict: 'failed',
        cases: [
          {
            id: 'web',
            label: 'web 1280',
            verdict: 'proven',
            expectations: [{ text: 'See the banner.', ok: true, traceIndex: 1 }],
            stills: [still],
          },
          { id: 'mobile', label: 'mobile 375', verdict: 'failed', expectations: [], stills: [] },
        ],
        counts: { proven: 1, failed: 1, missing: 0, scopeReview: 0 },
      },
    ],
    story: [
      {
        traceIndex: 1,
        nodeId: 'see-banner',
        action: 'ui.wait_for',
        intent: 'See the banner.',
        ok: true,
        proves: ['AC-1'],
        stills: [still],
        atMs: 100,
      },
    ],
    policy: { mode: 'stills', tier: 'org' },
    redaction: { scrubber: 'traces-export', version: 1 },
  };
}

test('one failed case outweighs any number of proven ones', () => {
  const of = (...verdicts: Parameters<typeof reduceEvidenceVerdict>[0][number]['verdict'][]) =>
    reduceEvidenceVerdict(verdicts.map((verdict) => ({ verdict })));
  assert.equal(of('proven', 'proven', 'failed', 'missing'), 'failed');
  assert.equal(of('proven', 'missing', 'scope-review'), 'missing');
  assert.equal(of('proven', 'scope-review', 'untestable'), 'scope-review');
  assert.equal(of('proven', 'untestable'), 'untestable');
  assert.equal(of('proven', 'proven'), 'proven');
  assert.equal(of(), 'missing');
});

test('the bundle id ignores key order and follows every fact', () => {
  const original = bundle();
  const reordered = Object.fromEntries(Object.entries(bundle()).reverse());
  assert.deepEqual(evidenceReviewBundleIssues(reordered), []);
  assert.equal(evidenceBundleId({ ...original, ...reordered }), evidenceBundleId(original));
  assert.match(evidenceBundleId(original), /^sha256:[0-9a-f]{64}$/u);
  assert.doesNotMatch(canonicalEvidenceBundleJson(original), /\n|": /u);
  const moved = bundle();
  moved.repo.headSha = '3'.repeat(40);
  assert.notEqual(evidenceBundleId(moved), evidenceBundleId(original));
});

test('a bundle that overstates its cases, hides a field or breaks a budget is refused', () => {
  assert.deepEqual(evidenceReviewBundleIssues(bundle()), []);
  const broken: [string, (value: EvidenceReviewBundle) => void, RegExp][] = [
    ['verdict', (v) => (v.criteria[0]!.verdict = 'proven'), /its cases make it failed/u],
    ['counts', (v) => (v.criteria[0]!.counts.proven = 2), /counts do not match/u],
    [
      'extra field',
      (v) => Object.assign(v.run, { token: 'x' }),
      /run\.token is not a bundle field/u,
    ],
    [
      'proven over a failed check',
      (v) => (v.criteria[0]!.cases[0]!.expectations[0]!.ok = false),
      /criteria\[0\] has a proven case with a failed check/u,
    ],
    [
      'one blob, two sizes',
      (v) => (v.story[0]!.stills = [{ ...still, bytes: 11 }]),
      /described in two ways/u,
    ],
    ['short sha', (v) => (v.repo.headSha = 'b73f0d8'), /headSha must be a full commit/u],
    ['time', (v) => (v.run.endedAt = 'yesterday'), /endedAt/u],
    ['duplicate id', (v) => v.criteria.push(v.criteria[0]!), /criteria repeats an id/u],
    [
      'ids the table prints alike',
      (v) => {
        v.criteria[0]!.id = 'AC 1';
        v.criteria.push({ ...v.criteria[0]!, id: 'AC \t  1 ' });
      },
      /criteria repeats an id/u,
    ],
    ['media in mode off', (v) => (v.policy.mode = 'off'), /mode off names media/u],
    [
      'local path',
      (v) => (v.task.initialAsk = 'See /Users/sam/app/notes.ts'),
      /absolute local path/u,
    ],
    ['gateway', (v) => (v.story[0]!.intent = 'Open ws://10.0.0.4:7777/ws'), /a gateway URL/u],
    [
      'bundle size',
      (v) => (v.criteria[0]!.cases[0]!.stills = [{ ...still, bytes: 41 * 1024 * 1024 }]),
      /bytes must be a whole number/u,
    ],
    [
      'clip in stills mode',
      (v) => {
        v.criteria[0]!.cases[0]!.clip = {
          video: { sha256: 'c'.repeat(64), mediaType: 'video/mp4', bytes: 5 },
          startMs: 0,
          endMs: 1_000,
        };
      },
      /clip in stills mode/u,
    ],
    [
      'long clip',
      (v) => {
        v.policy.mode = 'clips';
        v.criteria[0]!.cases[0]!.clip = {
          video: { sha256: 'c'.repeat(64), mediaType: 'video/mp4', bytes: 5 },
          startMs: 0,
          endMs: 20_001,
        };
      },
      /at most 20000 ms/u,
    ],
  ];
  for (const [name, change, expected] of broken) {
    const value = bundle();
    change(value);
    assert.match(evidenceReviewBundleIssues(value).join('\n'), expected, name);
  }
});

test('the bundle budget counts its own JSON, and no message repeats an id', () => {
  const full = bundle();
  const image = (digit: string, bytes: number) => ({ ...still, sha256: digit.repeat(64), bytes });
  full.criteria[0]!.cases[0]!.stills = ['b', 'c', 'd', 'e'].map((digit) =>
    image(digit, digit === 'b' ? 10 * 1024 * 1024 - 10 : 10 * 1024 * 1024),
  );
  assert.match(evidenceReviewBundleIssues(full).join('\n'), /bundle is \d+ bytes; the limit is/u);
  const secret = bundle();
  secret.criteria[0]!.id = 'ghp_secret';
  secret.criteria[0]!.cases[1]!.id = 'web';
  secret.criteria.push(secret.criteria[0]!);
  const issues = evidenceReviewBundleIssues(secret).join('\n');
  assert.match(issues, /repeats a case id/u);
  assert.doesNotMatch(issues, /ghp_secret/u);
});

test('private paths and addresses are found without catching app routes', () => {
  for (const text of [
    'at /Users/sam/app.ts',
    '(/home/sam/app/x)',
    'file:///etc/x',
    'see /opt/farm/app',
    'see /srv/app',
    'C:\\work\\x',
    '/private/var/x',
    'farmslot://view/#drops',
    'http://studio.local:5174/#run',
    'http://192.168.1.4/x',
  ])
    assert.ok(privateEvidenceTextIssue(text), text);
  for (const text of [
    'Open /home/settings',
    'GET /api/users/1',
    'https://example.com/tmp/x',
    'https://localhost.example.com/a',
    'and/or',
  ])
    assert.equal(privateEvidenceTextIssue(text), null, text);
  const cleaned = redactPrivateOrigins('Open http://localhost:3000/notes and https://example.com');
  assert.equal(cleaned, 'Open [REDACTED:local-url]/notes and https://example.com');
  assert.equal(privateEvidenceTextIssue(cleaned), null);
});

test('evidence.publish accepts each sink and names the field it refuses', () => {
  const accept = (publish: unknown) => validateProjectEvidenceConfig({ publish });
  accept({});
  accept({ sink: { kind: 'local-drop', dir: 'evidence' }, tier: 'public' });
  accept({ sink: { kind: 'http', url: 'https://evidence.example/put' }, credential: 'evidence' });
  accept({
    mode: 'clips',
    gifPreview: true,
    tier: 'org',
    credential: 'evidence-r2',
    sink: {
      kind: 's3',
      bucket: 'acme-evidence',
      region: 'auto',
      endpoint: 'https://account.r2.cloudflarestorage.com',
      prefix: 'pr/',
    },
  });
  const s3 = { kind: 's3', bucket: 'acme-evidence', region: 'eu-west-1' };
  for (const [publish, field] of [
    [{ mode: 'video' }, /publish\.mode/u],
    [{ token: 'x' }, /publish\.token is not a known field/u],
    [{ tier: 'signed' }, /signed is not available from a local-drop sink/u],
    [{ tier: 'signed', sink: s3, credential: 'a' }, /signed is not available from a s3 sink/u],
    [{ tier: null }, /publish\.tier|null is not available/u],
    [{ sink: null }, /sink/u],
    [{ gifPreview: true }, /gifPreview needs mode clips/u],
    [{ sink: { kind: 'github-artifacts-repo' } }, /artifacts_repo still selects it/u],
    [{ sink: { kind: 'http', url: 'http://evidence.example' } }, /sink\.url/u],
    [{ sink: { kind: 'http', url: 'https://user:pw@evidence.example' } }, /sink\.url/u],
    [{ sink: { kind: 'http', url: 'https://evidence.example' } }, /credential is required/u],
    [{ sink: s3 }, /credential is required/u],
    [{ sink: { ...s3, region: undefined }, credential: 'a' }, /needs a region/u],
    [{ sink: { ...s3, region: 'evil.example/' }, credential: 'a' }, /sink\.region/u],
    [{ sink: { ...s3, bucket: 'Bad_Bucket' }, credential: 'a' }, /sink\.bucket/u],
    [{ sink: { ...s3, prefix: '../x/' }, credential: 'a' }, /sink\.prefix/u],
    [{ sink: { ...s3, secret: 'x' }, credential: 'a' }, /sink\.secret is not a s3 field/u],
  ] as const)
    assert.throws(() => accept(publish), field);
});

test('the default is stills for the org, and public evidence of a private repo is opt-in', () => {
  assert.deepEqual(resolveEvidencePublishPolicy(undefined), {
    mode: 'stills',
    tier: 'org',
    sink: { kind: 'local-drop' },
    gifPreview: false,
    allowPublicFromPrivate: false,
  });
  const open = resolveEvidencePublishPolicy({ publish: { tier: 'public' } });
  assert.deepEqual(assertEvidenceTierAllowed(open, 'public'), { publicFromPrivate: false });
  for (const visibility of ['private', 'unknown'] as const) {
    assert.throws(() => assertEvidenceTierAllowed(open, visibility), {
      code: 'EVIDENCE_PUBLIC_FROM_PRIVATE',
    });
    assert.deepEqual(
      assertEvidenceTierAllowed({ ...open, allowPublicFromPrivate: true }, visibility),
      { publicFromPrivate: true },
    );
  }
});
