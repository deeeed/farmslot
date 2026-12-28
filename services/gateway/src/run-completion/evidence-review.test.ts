import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

import '../core/private-pool.test-support.js';

// The approval handoff end to end over a real recipe run folder and a real folder sink.
const root = mkdtempSync(path.join(tmpdir(), 'evidence-review-'));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
const sinkDir = path.join(root, 'sink');
const project = (name: string, mode: string) => {
  mkdirSync(path.join(root, 'projects', name), { recursive: true });
  writeFileSync(
    path.join(root, 'projects', name, 'project.json'),
    JSON.stringify({
      name,
      ci: { repo: 'acme/notes' },
      evidence: {
        publish: {
          mode,
          sink: { kind: 'local-drop', dir: sinkDir, publicUrl: 'https://evidence.example/r' },
        },
      },
    }),
  );
};
project('acme', 'stills');
project('quiet', 'off');

const { makeRun } = await import('./test-fixtures.js');
const { retainRunFixture } = await import('../run-engine/test-fixtures.js');
const {
  artifactsRepoEvidence,
  freezePackageEvidenceReview,
  packageEvidenceForBody,
  publicationPackageWithEvidence,
  publishApprovedEvidenceReview,
} = await import('./evidence-review.js');
const { linkPublishedEvidence, withEvidenceSection } = await import('./pr-body-render.js');
const noEmit = () => {};

const fixture = JSON.parse(
  readFileSync(
    new URL(
      '../../../../packages/recipe-runner/test/fixtures/visual-review-package.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as { files: Record<string, string> };

/** A real 2x2 PNG: the still encoder decodes it. */
function png(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
  };
  const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  const rows = Buffer.from([0, 200, 30, 30, 30, 200, 30, 0, 30, 30, 200, 250, 250, 250]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const RUN_ROOT = 'artifacts/recipe-runs/proof-1';
const STILL = `${RUN_ROOT}/stills/1.png`;

async function taskRun(name: string, projectName: string) {
  const taskDir = path.join(root, 'tasks', name);
  const dir = path.join(taskDir, RUN_ROOT);
  for (const [file, body] of Object.entries(fixture.files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), body);
  }
  writeFileSync(path.join(taskDir, STILL), png());
  writeFileSync(
    path.join(dir, 'summary.json'),
    JSON.stringify({
      ...JSON.parse(fixture.files['summary.json']!),
      endedAt: '2026-01-01T00:00:02.000Z',
    }),
  );
  writeFileSync(
    path.join(taskDir, 'artifacts/latest-valid-recipe-run.json'),
    JSON.stringify({ version: 1, relativeArtifactRoot: 'recipe-runs/proof-1' }),
  );
  writeFileSync(path.join(taskDir, 'task.md'), '# Task\n');
  const run = makeRun({
    id: `run-${name}`,
    project: projectName,
    taskFile: path.join(taskDir, 'task.md'),
  });
  await retainRunFixture(run);
  // Capture keeps media in the retained bundle and releases the staging copy.
  rmSync(path.join(taskDir, STILL));
  return run;
}

const input = (selectedEvidenceKeys: string[]) => ({
  headSha: 'b'.repeat(40),
  baseSha: 'a'.repeat(40),
  selectedEvidenceKeys,
  evidenceManifest: [{ path: STILL, purpose: 'screenshot' }],
});

test('the approved bundle is frozen with the package and published only as approved', async () => {
  const run = await taskRun('approved', 'acme');
  const frozenReview = await freezePackageEvidenceReview(run, input([STILL]));
  assert.ok(frozenReview);
  const { review } = frozenReview;
  assert.equal(review.mode, 'stills');
  assert.match(review.bundleId, /^sha256:[0-9a-f]{64}$/u);
  // The approval-time render reads the same table back from the frozen bundle.
  const approvedBody = withEvidenceSection('## Summary\n\nx', frozenReview.evidence);
  assert.equal(
    withEvidenceSection('## Summary\n\nx', await packageEvidenceForBody(run, review)),
    approvedBody,
  );
  assert.match(approvedBody, /## Evidence review/u);
  assert.doesNotMatch(approvedBody, /Open Evidence Review/u);
  assert.ok(!existsSync(sinkDir), 'nothing leaves the farm before approval');

  // A frozen bundle that changed after approval is refused, not republished.
  const hex = review.bundleId.slice('sha256:'.length);
  const frozen = path.join(
    path.dirname(run.taskFile!),
    'evidence-review/bundles',
    hex,
    'bundle.json',
  );
  const original = readFileSync(frozen, 'utf8');
  writeFileSync(frozen, original.replace('"text":"', '"text":"Not what was approved. '));
  await assert.rejects(
    publicationPackageWithEvidence(
      run,
      { draftBody: approvedBody, evidenceReview: review },
      noEmit,
    ),
    /not the one the package names/u,
  );
  writeFileSync(frozen, original);
  assert.ok(!existsSync(sinkDir), 'a refused bundle sends nothing');

  const events: string[] = [];
  const published = await publicationPackageWithEvidence(
    run,
    { draftBody: approvedBody, evidenceReview: review },
    (_event, payload) => events.push(payload.name ?? ''),
  );
  assert.deepEqual(events, ['publish-evidence']);
  assert.ok(existsSync(path.join(sinkDir, 'bundles', hex, 'index.html')));
  assert.equal(readdirSync(path.join(sinkDir, 'blobs/sha256')).length, 1);
  const link = `[Open Evidence Review](https://evidence.example/r/bundles/${hex}/index.html)`;
  assert.ok(published.draftBody.startsWith(`${approvedBody.trimEnd()}\n\n${link}`));
  // A package without an evidence review publishes its body as approved.
  const plain = await publicationPackageWithEvidence(run, { draftBody: '## Summary' }, noEmit);
  assert.ok(plain.draftBody.startsWith('## Summary'));
});

test('a still the package did not select never enters the bundle', async () => {
  const run = await taskRun('unselected', 'acme');
  const frozen = await freezePackageEvidenceReview(run, input([]));
  assert.ok(frozen);
  const evidence = await packageEvidenceForBody(run, frozen.review);
  assert.deepEqual(
    evidence?.bundle.criteria.flatMap((criterion) => criterion.cases.flatMap((c) => c.stills)),
    [],
  );
});

test('an attempt the package waived never lends its verdicts to the new head', async () => {
  const run = await taskRun('waived', 'acme');
  const decision = { path: 'artifacts/no-rerun.json', purpose: 'evidence-manifest-source' };
  const waived = { ...input([]), evidenceManifest: [decision] };
  assert.equal(await freezePackageEvidenceReview(run, waived), undefined);
  // The worker's own file waives nothing until the gateway froze it as the selection.
  const mirrored = { ...input([]), evidenceManifest: [{ ...decision, purpose: 'other' }] };
  assert.ok(await freezePackageEvidenceReview(run, mirrored));
});

test('mode off posts the table and publishes nothing', async () => {
  const run = await taskRun('off', 'quiet');
  const frozen = await freezePackageEvidenceReview(run, input([STILL]));
  assert.equal(frozen?.review.mode, 'off');
  const before = existsSync(sinkDir) ? readdirSync(sinkDir, { recursive: true }).length : 0;
  const published = await publishApprovedEvidenceReview(run, frozen!.review);
  assert.equal(published.publication, undefined);
  assert.equal(existsSync(sinkDir) ? readdirSync(sinkDir, { recursive: true }).length : 0, before);
  const body = withEvidenceSection('## Summary', published);
  assert.match(body, /Evidence media is off for this pull request/u);
  assert.equal(linkPublishedEvidence(body, published), body);
});

test('a run without a recipe attempt or evidence.publish has no evidence review', async () => {
  const bare = await taskRun('bare', 'acme');
  assert.equal(
    await freezePackageEvidenceReview({ ...bare, artifactBundle: undefined }, input([STILL])),
    undefined,
    'a run that retained nothing captured no attempt',
  );
  assert.equal(
    await freezePackageEvidenceReview(await taskRun('unknown', 'no-such-project'), input([STILL])),
    undefined,
  );
});

test('a project that changed its mode or tier after preparation needs a new package', async () => {
  project('shifting', 'stills');
  const run = await taskRun('shifting', 'shifting');
  const frozen = await freezePackageEvidenceReview(run, input([STILL]));
  assert.ok(frozen);
  project('shifting', 'off');
  await assert.rejects(
    publicationPackageWithEvidence(
      run,
      {
        draftBody: withEvidenceSection('## Summary', frozen.evidence),
        evidenceReview: frozen.review,
      },
      noEmit,
    ),
    /evidence\.publish changed since the package was prepared/u,
  );
});

test('a named bundle or mode off sends nothing to artifacts_repo and keeps the selection', async () => {
  const review = {
    bundleId: `sha256:${'a'.repeat(64)}`,
    mode: 'stills' as const,
    runPassed: true,
    policyDigest: 'sha256:x',
  };
  const selection = {
    selectedEvidenceKeys: [STILL],
    evidenceManifest: [{ path: STILL, purpose: 'screenshot' }],
    trustedEvidenceManifest: null,
  };
  const none = [undefined, undefined, undefined] as const;
  for (const [run, approved] of [
    [await taskRun('legacy-bundle', 'acme'), { evidenceReview: review }],
    [await taskRun('legacy-off', 'quiet'), {}],
  ] as const) {
    const result = await artifactsRepoEvidence(run, 7, approved, selection, ...none);
    assert.deepEqual(result.selectedEvidenceKeys, [STILL], 'integrity checks keep the selection');
    assert.equal(result.artifactUrls.size, 0);
    assert.deepEqual(result.body, { keys: [], manifest: null });
  }
  // Without either, the legacy step runs as before: this project names no artifacts_repo, so a
  // selected still refuses publication there, exactly as it did.
  await assert.rejects(
    artifactsRepoEvidence(await taskRun('legacy-on', 'acme'), 7, {}, selection, ...none),
    /no artifacts_repo configured/u,
  );
});

test('bundle text goes through the shared host scrubber: credentials refuse, names redact', async (t) => {
  // ADR-082: the CLI's trace scrubber with this host's inputs, read where the gateway reads them.
  const { currentFarmPaths, resolveReportedFarmPaths } =
    await import('@farmslot/protocol/node/farm-paths');
  const gateway = resolveReportedFarmPaths({ role: 'gateway', env: process.env });
  const config = currentFarmPaths('node').config;
  const hostFiles: [string, string][] = [
    // Where local setup writes the node token.
    [path.join(gateway.config, 'node.secret'), 'node-token-value-5678\n'],
    [
      path.join(gateway.pool, 'scrubhost.json'),
      JSON.stringify({ machine: 'scrubhost-mini', sshTarget: 'scrubops@scrubhost-mini' }),
    ],
    [
      path.join(config, 'gateways.json'),
      JSON.stringify({ gateways: { farm: { url: 'wss://farm.internal.example/ws' } } }),
    ],
    [path.join(config, 'evidence-r2.secret'), 'SINKACCESSKEY:sink-secret-part-value\n'],
  ];
  for (const [file, body] of hostFiles) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  t.after(() => {
    for (const [file] of hostFiles) rmSync(file, { force: true });
  });
  const run = await taskRun('scrubbed', 'acme');
  const freeze = (title: string) =>
    freezePackageEvidenceReview(
      {
        ...run,
        ticketData: {
          source: 'manual',
          title,
          description: '',
          acceptanceCriteria: [],
          affectedArea: '',
          stepsToReproduce: [],
          screenshots: [],
          labels: [],
        },
      },
      input([STILL]),
    );

  const redacted = await freeze('scrubops checked scrubhost-mini; mail qa-lead@example.org');
  const ask = redacted?.evidence.bundle.task.initialAsk ?? '';
  assert.match(ask, /\[REDACTED:username\] checked <machine>; mail \[REDACTED:email\]/u);
  assert.equal(redacted?.evidence.bundle.redaction.scrubber, 'traces-export');

  for (const [title, rule] of [
    ['token node-token-value-5678 in the log', 'secret-value'],
    ['the sink key sink-secret-part-value', 'secret-value'],
    ['SINKACCESSKEY was used', 'secret-value'],
    [`GITHUB_TOKEN=ghp_${'a'.repeat(36)}`, 'token'],
    ['sentry https://abc123@o1.ingest.sentry.io/42', 'dsn'],
    [`privateKey = 0x${'ab'.repeat(32)}`, 'private-key'],
    ['open https://farm.internal.example/#runs', 'gateway-url'],
    ['{"password":"privatepass1234","password":""}', 'duplicate-json-key'],
  ])
    await assert.rejects(freeze(title), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'EVIDENCE_BUNDLE_PRIVATE', title);
      assert.match(error.message, new RegExp(`private data \\(${rule}\\)`, 'u'), title);
      return true;
    });
});
