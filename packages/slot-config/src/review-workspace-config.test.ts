import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(path.join(tmpdir(), 'review-workspace-config-'));
process.env.FARMSLOT_PROJECTS_DIR = root;
const {
  loadProjectVars,
  normalizeRawReviewWorkspaces,
  normalizeRawStaticReview,
  validateReviewConfig,
} = await import('./config.js');
after(() => rm(root, { recursive: true, force: true }));

test('review inactivity minutes are configurable and require a positive finite value', () => {
  assert.doesNotThrow(() =>
    validateReviewConfig({ review: { review_inactivity_timeout_min: 5 } }, 'project.json'),
  );
  for (const minutes of [0, -1, NaN, Infinity]) {
    assert.throws(
      () =>
        validateReviewConfig(
          { review: { review_inactivity_timeout_min: minutes } },
          'project.json',
        ),
      /review.review_inactivity_timeout_min must be positive/,
    );
  }
});

test('machine reviewer capacity accepts a non-negative integer limit, 0 disabling it', () => {
  assert.equal(normalizeRawReviewWorkspaces(undefined, 'machine.json'), undefined);
  assert.deepEqual(normalizeRawReviewWorkspaces({ max_concurrent: 0 }, 'machine.json'), {
    maxConcurrent: 0,
  });
  assert.deepEqual(normalizeRawReviewWorkspaces({ max_concurrent: 3 }, 'machine.json'), {
    maxConcurrent: 3,
  });
  for (const raw of [
    null,
    [],
    true,
    {},
    { max_concurrent: -1 },
    { max_concurrent: 1.5 },
    { max_concurrent: '3' },
    { max_concurrent: NaN },
    { max_concurrent: Infinity },
    { max_concurrent: Number.MAX_SAFE_INTEGER + 1 },
    { max_concurrent: 3, root: '/operator/path' },
  ]) {
    assert.throws(
      () => normalizeRawReviewWorkspaces(raw, 'machine.json'),
      /machine.json: review_workspaces/,
    );
  }
});

test('pool.schema.json accepts exactly the review capacities the runtime reader accepts', () => {
  const schema = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../../../schemas/pool.schema.json', import.meta.url)),
      'utf8',
    ),
  );
  const rule = schema.properties.review_workspaces.properties.max_concurrent;
  for (const value of [-1, 0, 1, 3]) {
    const read = () => normalizeRawReviewWorkspaces({ max_concurrent: value }, 'machine.json');
    if (value >= rule.minimum && value <= rule.maximum) assert.doesNotThrow(read, `value ${value}`);
    else assert.throws(read, /machine.json: review_workspaces/, `value ${value}`);
  }
});

test('static-review config preserves fixture guidance and accepts a catalog id', () => {
  assert.equal(normalizeRawStaticReview(undefined, 'project.json'), undefined);
  assert.deepEqual(normalizeRawStaticReview({}, 'project.json'), {});
  assert.deepEqual(normalizeRawStaticReview({ instruction_files: ['review.md'] }, 'project.json'), {
    instructionFiles: ['review.md'],
  });
  assert.deepEqual(
    normalizeRawStaticReview(
      {
        template_id: 'team/perps-review',
        instruction_files: ['runtime/review.md'],
      },
      'project.json',
    ),
    {
      templateId: 'team/perps-review',
      instructionFiles: ['runtime/review.md'],
    },
  );
});

test('project loader rejects malformed review templates without changing unconfigured projects', async () => {
  const cases = [
    undefined,
    {},
    { instruction_files: ['review.md'] },
    { template_id: 'team/review' },
    null,
    [],
    true,
    { template_id: '' },
    { template_id: '  ' },
    { template_id: 7 },
    { template_id: 'team/review ' },
    { template_id: 'team/\nreview' },
    { template_id: null },
    { instruction_files: 'review.md' },
    { instruction_files: [7] },
    { steps: ['review'] },
  ];
  for (const [index, raw] of cases.entries()) {
    const project = `project-${index}`;
    const directory = path.join(root, project);
    await mkdir(directory);
    await writeFile(
      path.join(directory, 'project.json'),
      JSON.stringify({ name: project, static_review: raw }),
    );
    if (index < 4) {
      assert.deepEqual((await loadProjectVars(project)).projectJson.static_review, raw);
    } else {
      await assert.rejects(loadProjectVars(project), /static_review/);
    }
  }
});

test('static review domain and file-only support are validated and detached from input config', () => {
  const raw = {
    domain: 'perps',
    support: {
      skills: [
        {
          name: 'mms-perps-review-pr',
          root: { env: 'PUBLIC_SKILLS' },
          subpath: 'domains/perps/skills/review',
          entry: 'skill.md',
        },
      ],
      libraries: [{ name: 'perps', root: { env: 'TEAM_LIBRARY' } }],
      runtime: { name: 'harness', root: { projectPath: 'installed' }, entry: 'dist/cli.js' },
      environment: { LIBRARY: 'perps={{support}}/libraries/perps' },
    },
  };
  const selected = normalizeRawStaticReview(raw, 'project.json')!;
  assert.equal(selected.domain, 'perps');
  assert.deepEqual(selected.support, raw.support);
  raw.support.skills[0].name = 'changed';
  assert.equal(selected.support?.skills?.[0].name, 'mms-perps-review-pr');
  for (const value of [
    { domain: '../perps' },
    { support: { command: 'npm install' } },
    { support: { runtime: { name: 'tool', root: { env: 'TOOL' }, entry: 'install.sh' } } },
    { support: { skills: [{ name: 'review', root: { env: 'SOURCE' }, entry: '../escape.md' }] } },
    { support: { environment: { NODE_OPTIONS: '--require remote.js' } } },
    { support: { environment: { LIBRARY: '{{unfrozen}}/library' } } },
  ])
    assert.throws(() => normalizeRawStaticReview(value, 'project.json'), /project.json:/);
});

test('support environment may bind {{<key>_repo}} only for declared reference repos', () => {
  const referenceRepos = {
    mobile: { repo_url: 'https://example.com/mm.git', local_name: 'mm-ref' },
  };
  const support = (value: string) => ({ support: { environment: { REF: value } } });
  assert.deepEqual(
    normalizeRawStaticReview(support('{{mobile_repo}}/app'), 'project.json', referenceRepos)
      ?.support?.environment,
    { REF: '{{mobile_repo}}/app' },
  );
  assert.throws(
    () => normalizeRawStaticReview(support('{{mobile_repo}}'), 'project.json'),
    /unsupported support environment binding REF/,
  );
  assert.throws(
    () => normalizeRawStaticReview(support('{{core_repo}}'), 'project.json', referenceRepos),
    /unsupported support environment binding REF/,
  );
});

test('slotless workspace policy accepts two days and an absolute execution-node root', () => {
  assert.deepEqual(
    normalizeRawStaticReview(
      { workspace: { retention_days: 2, root: '/Volumes/review-disk/workspaces' } },
      'project.json',
    )?.workspace,
    { retentionDays: 2, root: '/Volumes/review-disk/workspaces' },
  );
  for (const workspace of [
    { retention_days: 0 },
    { retention_days: -1 },
    { retention_days: 1.5 },
    { retention_days: '2' },
    { root: 'relative/path' },
    { root: '' },
    { unexpected: true },
  ]) {
    assert.throws(
      () => normalizeRawStaticReview({ workspace }, 'project.json'),
      /static_review.workspace/,
    );
  }
});

// ADR-0073 Amendment 1: a project whose review rules come from its installation, not a
// required skill, declares its rule pack on the static review beside its instruction files.
test('static-review config accepts a rule pack declaration and refuses a malformed one', () => {
  assert.deepEqual(
    normalizeRawStaticReview(
      {
        instruction_files: ['runtime/review-quality.md'],
        rule_pack: { pack: 'runtime/review-pack.json', client: 'farmslot', level: 'static' },
      },
      'project.json',
    ),
    {
      instructionFiles: ['runtime/review-quality.md'],
      rulePack: { pack: 'runtime/review-pack.json', client: 'farmslot', level: 'static' },
    },
  );
  for (const [rulePack, message] of [
    [
      { pack: '../review-pack.json', client: 'farmslot', level: 'static' },
      /rule_pack\.pack must be skill-relative/,
    ],
    [
      { pack: 'runtime/review-pack.json', client: 'farmslot', level: 'living' },
      /rule_pack\.level must be static or full/,
    ],
    [
      { pack: 'runtime/review-pack.json', level: 'static' },
      /rule_pack\.client must be a simple name/,
    ],
    ['runtime/review-pack.json', /rule_pack must be an object/],
  ] as const)
    assert.throws(() => normalizeRawStaticReview({ rule_pack: rulePack }, 'project.json'), message);
});
