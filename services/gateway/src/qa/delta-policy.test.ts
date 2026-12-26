import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import type { QaInput, Run, RunCreateParams, RunTicketData } from '@farmslot/protocol';

// Real Git history in a real slot checkout: nothing here stubs Git, the slot or the run store.
const root = mkdtempSync(path.join(tmpdir(), 'qa-delta-'));
const machine = hostname().split('.')[0]!;
const repo = path.join(root, 'slot');
const origin = path.join(root, 'origin.git');
const upstream = path.join(root, 'upstream');
const project = 'qa-delta';
const environment = {
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_MACHINE: machine,
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
};
const previous = Object.fromEntries(
  Object.keys(environment).map((key) => [key, process.env[key]] as const),
);
Object.assign(process.env, environment);
after(() => {
  for (const [key, value] of Object.entries(previous))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
function commit(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(upstream, name)), { recursive: true });
    writeFileSync(path.join(upstream, name), text);
  }
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'change');
  return git(upstream, 'rev-parse', 'HEAD');
}
mkdirSync(upstream, { recursive: true });
git(upstream, 'init', '-q', '-b', 'main');
const baseSha = commit({ 'src/order.ts': 'base' });
const priorHead = commit({ 'src/order.ts': 'prior' });
execFileSync('git', ['clone', '-q', '--bare', upstream, origin]);
git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
execFileSync('git', ['clone', '-q', origin, repo]);
/** A head pushed after the slot cloned, so staging has to fetch it. */
function pushed(files: Record<string, string>, from = priorHead): string {
  git(upstream, 'checkout', '-q', '--detach', from);
  const sha = commit(files);
  git(upstream, 'push', '-q', origin, `${sha}:refs/heads/h-${sha.slice(0, 12)}`);
  return sha;
}

mkdirSync(path.join(root, 'pool'));
writeFileSync(
  path.join(root, 'pool', `${machine}.json`),
  JSON.stringify({
    machine,
    host: 'localhost',
    os: 'darwin',
    slots: [{ id: 'delta-slot', project, repo, session: 'delta-slot', platform: 'cli' }],
  }),
);
const profiles = [
  { id: 'pr', title: 'PR', template_id: 'qa/shared', inputs: { scope: { kind: 'pr' } } },
  {
    id: 'release',
    title: 'Release',
    template_id: 'qa/shared',
    inputs: { scope: { kind: 'range', base: 'v1', head: 'v2' } },
  },
  {
    id: 'sign-off',
    title: 'Sign-off',
    template_id: 'qa/shared',
    sign_off: true,
    inputs: { scope: { kind: 'pr' } },
  },
  { id: 'opaque', title: 'Opaque', template_id: 'qa/shared' },
  {
    id: 'official',
    title: 'Official build',
    template_id: 'qa/shared',
    inputs: { scope: { kind: 'pr' }, proof_lane: 'official-unmodified' },
  },
];
mkdirSync(path.join(root, 'projects', project), { recursive: true });
writeFileSync(
  path.join(root, 'projects', project, 'project.json'),
  JSON.stringify({
    name: project,
    ci: { repo: 'example/app' },
    execution_templates: { sources: [] },
    qa: { default_profile: 'pr', profiles },
  }),
);

const { runCreate } = await import('../methods/run.js');
const { getRun, updateRun, updateRunStep, deleteRun } = await import('../runs/store.js');
const { writeQaInput, buildQaTaskSection } = await import('../tasks/qa-input.js');
const { firstOutputFixture, proofInputFixture } =
  await import('../evals/first-output.test-support.js');
const { evalExperimentCreate } = await import('../methods/eval.js');
const { outputReviewDecisions } = await import('../run-completion/output.js');

const params: RunCreateParams = {
  flowType: 'qa',
  project,
  ticketOrPr: 'example/app#42',
  mode: 'autonomous',
  qaProfileId: 'pr',
  qaInputs: {},
  executionTemplateId: 'qa/shared',
};
async function cleanup(id: string) {
  if (!getRun(id)) return;
  updateRun(id, { status: 'done', completedAt: new Date().toISOString() });
  await deleteRun(id);
}

const { executionTemplate } = proofInputFixture();
const digest = (letter: string) => 'sha256:' + letter.repeat(64);
const ticketData: RunTicketData = {
  source: 'github',
  title: 'Orders',
  description: 'Keep the order total.',
  acceptanceCriteria: [],
  affectedArea: '',
  stepsToReproduce: [],
  screenshots: [],
  labels: [],
};
/** The receipt MONITOR stores after the evidence gate; `b` was only claimed by the drafts. */
const proofText = JSON.stringify({ version: 1 });
const validated = {
  headSha: priorHead,
  proofDigest: 'sha256:' + createHash('sha256').update(proofText).digest('hex'),
  packages: [
    { caseId: 'smoke', path: 'qa-suite/smoke', digest: digest('1') },
    { caseId: 'a', path: 'qa-suite/a', digest: digest('2') },
  ],
};

async function prior(
  t: TestContext,
  options: {
    status?: 'done' | 'failed';
    proof?: boolean;
    receipt?: object | null;
    fields?: Partial<Run>;
  } = {},
) {
  const { run } = await runCreate(params, () => {}, { awaitPersist: true });
  t.after(() => cleanup(run.id));
  const dir = path.join(root, run.id);
  const write = (name: string, value: unknown) => {
    const file = path.join(dir, 'artifacts', name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  write('qa-scope.json', { headSha: priorHead, baseSha });
  if (options.proof !== false) write('qa-proof.json', { version: 1 });
  write('qa-suite/suite-scope.json', { cases: [{ id: 'smoke' }, { id: 'b' }, { id: 'a' }] });
  write('qa-suite/suite-result.json', {
    resolutions: [
      { id: 'smoke', kind: 'verdict', status: 'pass' },
      { id: 'a', kind: 'verdict', status: 'pass' },
      { id: 'b', kind: 'verdict', status: 'pass' },
    ],
  });
  writeFileSync(path.join(dir, 'TASK.md'), '# QA');
  if (options.receipt !== null)
    updateRunStep(run.id, 'monitor', {
      status: 'done',
      outputs: { qaEvidence: options.receipt ?? validated },
    });
  return updateRun(run.id, {
    ticketData,
    executionTemplate,
    taskFile: path.join(dir, 'TASK.md'),
    status: options.status ?? 'done',
    ...options.fields,
  });
}

async function stage(
  t: TestContext,
  source: Run,
  headSha: string | undefined,
  extra: Partial<Run> = {},
  request: Partial<RunCreateParams> = { qaDeltaPolicy: 'delta-only' },
) {
  const { run } = await runCreate({ ...params, priorQaRunId: source.id, ...request }, () => {}, {
    awaitPersist: true,
  });
  t.after(() => cleanup(run.id));
  updateRun(run.id, {
    slotId: 'delta-slot',
    ticketData,
    executionTemplate,
    ...(headSha ? { qaSource: { headSha, baseSha } } : {}),
    ...extra,
  });
  const task = path.join(root, run.id);
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  await writeQaInput(task, getRun(run.id)!);
  // A gateway that restarts here must find the decision qa.json was written from.
  const onDisk: Run = JSON.parse(
    readFileSync(path.join(environment.FARMSLOT_RUNS_DIR, `${run.id}.json`), 'utf8'),
  );
  assert.deepEqual(onDisk.priorQa?.delta, getRun(run.id)!.priorQa?.delta);
  // A retried initialization rewrites the same bytes from the recorded decision.
  await writeQaInput(task, getRun(run.id)!);
  const input = JSON.parse(readFileSync(path.join(task, 'inputs/qa.json'), 'utf8')).priorQa;
  const staged = getRun(run.id)!;
  const text = buildQaTaskSection(task, staged);
  // One active run per ticket: the next admission needs this one gone.
  await cleanup(run.id);
  return { input, staged, text };
}

test('delta-only stages carry-forward candidates for an ordinary fast-forward delta', async (t) => {
  const source = await prior(t);
  const headSha = pushed({ 'src/order.ts': 'next' });
  const { input, staged, text } = await stage(t, source, headSha);
  assert.equal(input.requestedDeltaPolicy, 'delta-only');
  assert.equal(input.deltaPolicy, 'delta-only');
  assert.equal(input.deltaRelation, 'fast-forward');
  assert.equal(input.deltaUpgradeReason, undefined);
  // The drafts also claim a pass for `b`, but the evidence gate never validated it.
  assert.deepEqual(input.carryForwardCases, [
    { caseId: 'a', recipeDigest: digest('2') },
    { caseId: 'smoke', recipeDigest: digest('1') },
  ]);
  assert.equal(staged.priorQa?.delta?.headSha, headSha);
  assert.match(text, /CARRIED_FORWARD[\s\S]*never as PASS/);
  assert.doesNotMatch(text, /Run ALL suite cases on the new HEAD with/);
  const [decision] = outputReviewDecisions(
    { ...staged, completionPolicy: 'artifact-only' },
    {
      workerFinished: true,
      reportPath: 'artifacts/report.md',
      manifestDigest: 'digest',
      artifactManifest: [],
      capturedAt: new Date().toISOString(),
    },
  );
  assert.match(decision!.description, /CARRIED_FORWARD cases were proved at [a-f0-9]{9}/);
});

test('omitting the policy or asking for replay-all leaves the v1 inputs unchanged', async (t) => {
  const source = await prior(t);
  const headSha = pushed({ 'src/order.ts': 'default' });
  for (const request of [{}, { qaDeltaPolicy: 'replay-all' as const }]) {
    const { input, staged, text } = await stage(t, source, headSha, {}, request);
    assert.deepEqual(Object.keys(input).sort(), [
      'baseSha',
      'headSha',
      'proofDigest',
      'runId',
      'stagedDir',
      'version',
    ]);
    assert.equal(staged.priorQa?.delta, undefined);
    assert.match(text, /Run ALL suite cases on the new HEAD with `replay-all`/);
  }
});

const overridden = (dirty: boolean) => ({
  ...executionTemplate,
  skillsSourceOverride: {
    mode: 'path' as const,
    resolvedSha: 'd'.repeat(40),
    dirty,
    digest: 'd'.repeat(64),
  },
});

test('criteria or instructions that both runs could not establish are not unchanged', async (t) => {
  const headSha = pushed({ 'src/order.ts': 'unknown' });
  const link = 'https://jira.example.test/browse/ORD-1';
  const linked = (title: string) => ({
    ...ticketData,
    linkedTickets: [{ ref: 'ORD-1', url: link, title, description: '', source: 'jira' as const }],
  });
  const cases: Array<[string | undefined, Partial<Run>]> = [
    [undefined, { ticketData: linked('Round totals') }],
    ['criteria-changed', { ticketData: linked('') }],
    ['criteria-changed', { ticketData: { ...ticketData, description: `Fixes ${link}` } }],
    ['criteria-changed', { ticketData: { ...ticketData, jiraKey: 'ORD-1' } }],
    [undefined, { executionTemplate: overridden(false) }],
    ['template-changed', { executionTemplate: overridden(true) }],
    ['template-changed', { executionTemplate: { ...executionTemplate, sourceDirty: true } }],
  ];
  for (const [code, fields] of cases) {
    const source = await prior(t, { fields });
    const { input } = await stage(t, source, headSha, fields);
    assert.equal(input.deltaUpgradeReason?.code, code, JSON.stringify(fields));
    await cleanup(source.id);
  }
});

test('any doubt upgrades delta-only to replay-all and records why', async (t) => {
  const source = await prior(t);
  const next = pushed({ 'src/order.ts': 'upgrade' });
  const cases: Array<[string, string | undefined, string, Partial<Run>?]> = [
    ['high-impact-change', pushed({ 'src/core/engine.ts': 'x' }), 'fast-forward'],
    ['high-impact-change', pushed({ 'yarn.lock': 'x' }), 'fast-forward'],
    ['history-rewritten', pushed({ 'src/order.ts': 'forced' }, baseSha), 'rewritten'],
    ['history-unknown', 'f'.repeat(40), 'unknown'],
    ['same-head', priorHead, 'identical'],
    ['head-unknown', undefined, 'unknown'],
    ['release-branch', next, 'fast-forward', { branch: 'release/1.2.0' }],
    [
      'criteria-changed',
      next,
      'fast-forward',
      { ticketData: { ...ticketData, description: 'Round the order total.' } },
    ],
    ['criteria-changed', next, 'fast-forward', { ticketData: undefined }],
    [
      'template-changed',
      next,
      'fast-forward',
      { executionTemplate: { ...executionTemplate, sha256: 'd'.repeat(64) } },
    ],
    [
      'template-changed',
      next,
      'fast-forward',
      { executionTemplate: { ...executionTemplate, sourceRevision: 'd'.repeat(40) } },
    ],
    ['template-changed', next, 'fast-forward', { executionTemplate: overridden(false) }],
  ];
  for (const [code, headSha, relation, extra] of cases) {
    const { input, staged } = await stage(t, source, headSha, extra);
    assert.equal(input.deltaPolicy, 'replay-all', code);
    assert.equal(input.deltaUpgradeReason.code, code);
    assert.equal(input.deltaRelation, relation, code);
    assert.deepEqual(input.carryForwardCases, [], code);
    assert.deepEqual(staged.priorQa?.delta?.upgradeReason, input.deltaUpgradeReason, code);
  }
});

test('a prior run without completed proof, or with other inputs, cannot be carried', async (t) => {
  const headSha = pushed({ 'src/order.ts': 'unproved' });
  const reason = async (source: Run, request?: Partial<RunCreateParams>) =>
    (await stage(t, source, headSha, {}, { qaDeltaPolicy: 'delta-only', ...request })).input
      .deltaUpgradeReason.code;
  const proved = await prior(t);
  assert.equal(await reason(proved, { qaInputs: { flag: 'treatment' } }), 'inputs-changed');
  await cleanup(proved.id);
  for (const options of [
    { proof: false },
    { status: 'failed' as const },
    { receipt: null },
    { receipt: { ...validated, headSha: baseSha } },
    // The retained proof is not the document the evidence gate accepted.
    { receipt: { ...validated, proofDigest: digest('f') } },
    { receipt: { ...validated, proofDigest: undefined } },
    { receipt: { ...validated, packages: [{ path: 'qa-suite/a', digest: digest('2') }] } },
  ]) {
    const source = await prior(t, options);
    assert.equal(await reason(source), 'prior-unproved', JSON.stringify(options));
    await cleanup(source.id);
  }
});

test('release, sign-off, unscoped and blind flows refuse delta-only with a typed error', async (t) => {
  const source = await prior(t);
  const request = { ...params, priorQaRunId: source.id, qaDeltaPolicy: 'delta-only' as const };
  const refused = { code: 'QA_DELTA_POLICY_REFUSED' };
  for (const qaProfileId of ['release', 'sign-off', 'opaque'])
    await assert.rejects(
      runCreate({ ...request, qaProfileId }, () => {}),
      refused,
      qaProfileId,
    );
  // A request scope cannot turn a release or unscoped profile into a dev loop.
  for (const qaProfileId of ['release', 'opaque'])
    await assert.rejects(
      runCreate({ ...request, qaProfileId, qaInputs: { scope: { kind: 'pr' } } }, () => {}),
      refused,
    );
  const scopes: QaInput[] = [
    { kind: 'window', hours: 24 },
    { kind: 'ref', ref: 'main' },
    { kind: 'pr', proofLane: 'official-unmodified' },
  ];
  for (const scope of scopes)
    await assert.rejects(
      runCreate({ ...request, qaInputs: { scope } }, () => {}),
      refused,
    );
  for (const lane of ['proof_lane', 'proofLane'])
    await assert.rejects(
      runCreate({ ...request, qaInputs: { [lane]: 'official-unmodified' } }, () => {}),
      refused,
      lane,
    );
  await assert.rejects(
    runCreate({ ...request, qaProfileId: 'official' }, () => {}),
    refused,
  );
  await assert.rejects(
    runCreate({ ...request, priorQaRunId: undefined }, () => {}),
    refused,
  );
  const blind = await firstOutputFixture(path.join(root, 'blind'), source);
  blind.engineState!.evalExperiment!.blind!.proof = proofInputFixture();
  await assert.rejects(
    runCreate({ ...request, engineState: blind.engineState }, () => {}),
    refused,
  );
  const experiment = {
    project,
    taskProfile: 'proof' as const,
    source: { kind: 'git-ref' as const, ref: 'main' },
    qaDeltaPolicy: 'delta-only',
  };
  await assert.rejects(evalExperimentCreate(experiment), refused);
});
