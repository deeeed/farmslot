// @farmslot:serial — writes fixed-name template variants into the shared repo
// `projects/<project>/templates/worker/` directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import {
  applyArtifactOnlyTaskPolicy,
  assertArtifactOnlyTaskGuard,
  BLIND_EVAL_NO_COMMIT_RULE,
} from '@farmslot/agent-runtime';
import {
  buildEvalRunDisplay,
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  enumerateChecklistCheckboxes,
  PLANNING_CONTEXT_MAX_RELATIONS,
  type PlanningContextProjection,
  type Run,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';
import { normalizeRawRuntimeCapabilities } from '@farmslot/slot-config';

import {
  assertBlindWorkerSurfaces,
  buildBlindInputAuditCommand,
  referenceInputMarkers,
} from '../evals/blind-inputs.js';
import { unavailableDiff } from '../evals/package-store.js';
import { workerFamilyId } from '../evals/trial-policy.js';
import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { buildSmartBranch } from '../intelligence/engine.js';
import { candidateVariant } from '../methods/eval.js';
import { farmslotRoot } from '../projects/repo-root.js';

import { writeTaskFixture } from './writer.test-support.js';

// These tests exercise runs on the committed demo pool's slots (demo-ff-1),
// which the loaders hide unless explicitly opted in.
process.env.FARMSLOT_DEMO_POOL = '1';

// Template-selection regressions use an isolated configured catalog.
const legacyProject = `writer-legacy-${process.pid}-farm`;
const legacyPack = path.join(farmslotRoot(), 'projects', legacyProject);
before(async () => {
  await cp(path.join(farmslotRoot(), 'projects/farmslot-farm'), legacyPack, { recursive: true });
  const configFile = path.join(legacyPack, 'project.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  config.name = legacyProject;
  config.execution_templates ??= { sources: [] };
  await writeFile(configFile, JSON.stringify(config));
});
after(() => rm(legacyPack, { recursive: true, force: true }));

test('writeTaskFile downloads Jira images when supplied ticket data has no screenshot names', async (t) => {
  const { invalidateProjectVarsCache } = await import('@farmslot/slot-config');
  const configFile = path.join(legacyPack, 'project.json');
  const originalConfig = await readFile(configFile, 'utf8');
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEn8AAAAASUVORK5CYII=',
    'base64',
  );
  const requested: string[] = [];
  const server = createServer((req, res) => {
    requested.push(req.url!);
    if (req.url === '/rest/api/3/issue/PROJ-42?fields=attachment') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          fields: {
            attachment: [
              { filename: 'design.png', mimeType: 'image/png', content: `${baseUrl}/design.png` },
              { filename: 'notes.txt', mimeType: 'text/plain', content: `${baseUrl}/notes.txt` },
            ],
          },
        }),
      );
    } else if (req.url === '/design.png') {
      res.setHeader('Content-Type', 'image/png');
      res.end(image);
    } else {
      res.writeHead(404).end();
    }
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const authEnv = {
    FARMSLOT_WRITER_TEST_JIRA_EMAIL: 'test@example.invalid',
    FARMSLOT_WRITER_TEST_JIRA_TOKEN: 'test-only',
  };
  for (const [name, value] of Object.entries(authEnv)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const config = JSON.parse(originalConfig);
  config.jira = {
    base_url: baseUrl,
    email_env: 'FARMSLOT_WRITER_TEST_JIRA_EMAIL',
    api_token_env: 'FARMSLOT_WRITER_TEST_JIRA_TOKEN',
  };
  await writeFile(configFile, JSON.stringify(config));
  invalidateProjectVarsCache(legacyProject);
  let taskPath = '';
  t.after(async () => {
    await writeFile(configFile, originalConfig);
    invalidateProjectVarsCache(legacyProject);
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
  });
  const run = makeRun('PROJ-42', 'jira-attachments');
  run.project = legacyProject;
  run.ticketData = {
    ...run.ticketData!,
    source: 'jira',
    jiraKey: 'PROJ-42',
    description: 'Caller-authored description',
    acceptanceCriteria: ['Preserve caller acceptance criteria'],
  };
  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
  assert.deepEqual(await readFile(path.join(path.dirname(taskPath), 'assets/design.png')), image);
  assert.deepEqual(requested, ['/rest/api/3/issue/PROJ-42?fields=attachment', '/design.png']);
  const task = await readFile(taskPath, 'utf8');
  assert.match(task, /Caller-authored description/);
  assert.match(task, /Preserve caller acceptance criteria/);
  assert.deepEqual(run.ticketData.screenshots, []);
});

import { buildPlanningContextSection } from './planning-context.js';
import { CHECKLIST_MARKER_INPUT } from './sidecars.js';

// Template provenance now rides in inputs/handoff.json beside the run identity.
async function readProvenance(taskPath: string): Promise<Record<string, unknown>> {
  const handoff = JSON.parse(
    await readFile(path.join(path.dirname(taskPath), 'inputs', 'handoff.json'), 'utf-8'),
  ) as { templateProvenance: Record<string, unknown> };
  return handoff.templateProvenance;
}
import {
  appendRuntimeCapabilityAndPlanningContext,
  artifactOnlyReplayForRun,
  buildTaskFolderPrefix,
  buildTemplateProvenance,
  checklistForInteractiveDev,
  COMMENT_SUMMARY_MAX_ROWS,
  type CommentRow,
  findTaskDirCollisions,
  formatPrTitleSuffix,
  generateTaskSchema,
  isBotAuthor,
  PREVIOUS_REVIEW_JSON_INPUT,
  PREVIOUS_REVIEW_MD_INPUT,
  renderCommentSummary,
  STATIC_REVIEW_INSTRUCTIONS_DIR,
  writePreviousReviewInputs,
  writeStaticReviewInstructionInputs,
} from './writer.js';

test('configured-provider workers plan proof with prepared resources and retain planning context', () => {
  const providers = normalizeRawRuntimeCapabilities({
    providers: {
      'browser-cdp': {
        label: 'Browser / CDP',
        version: '1',
        share_policy: 'exclusive',
        cost: {
          class: 'high',
          resources: [{ id: 'cdp-port', access: 'exclusive', kind: 'port' }],
        },
        actions: {
          acquire: { kind: 'slot-action', action_id: 'browser-start' },
          health: { kind: 'slot-action', action_id: 'browser-health' },
          release: { kind: 'slot-action', action_id: 'browser-stop' },
        },
        release_effects: ['Stop the browser'],
      },
    },
  })!.providers;
  const task = appendRuntimeCapabilityAndPlanningContext(
    '# Worker task\n',
    '.task/run-a',
    providers,
    {
      backlogItemId: 'MANUAL-000073',
      relations: [
        {
          label: 'depends-on',
          direction: 'upstream',
          targetKind: 'backlog',
          targetId: 'MANUAL-000072',
          targetRef: 'MANUAL-000072',
          targetTitle: 'Roadmap delivery/planning lineage',
          source: 'work-graph-reference',
          schedulerAuthority: false,
          reason: 'related planning context',
        },
      ],
      generatedAt: '2026-08-11T00:00:00.000Z',
      snapshotHash: 'snapshot-1',
    },
  );

  assert(task.indexOf('Runtime capability proof plan') < task.indexOf('Related planning context'));
  assert.match(task, /Gateway owns runtime capability lifecycle/);
  assert.match(task, /prepared resources/);
  assert.doesNotMatch(task, /runtime\.capability\.(list|acquire|status|release)/);
  assert.match(task, /`browser-cdp` — Browser \/ CDP; high cost; exclusive/);
  assert.match(task, /MANUAL-000072.*Roadmap delivery\/planning lineage/);
  assert.match(task, /inputs\/runtime-capability-catalog\.json/);
});

test('worker proof guides use prepared resources without control-plane lease calls', async () => {
  for (const file of [
    'projects/farmslot-farm/templates/worker/dev.md',
    'projects/farmslot-farm/fixtures/runtime/recipe-quality.md',
  ]) {
    const guide = await readFile(path.join(farmslotRoot(), file), 'utf8');
    assert.doesNotMatch(guide, /runtime\.capability\.(list|acquire|status|release)/, file);
    assert.match(guide, /prepared/i, file);
    assert.match(guide, /blocked/i, file);
  }
});

test('a project without capability providers is told the prepared runtime is the proof resource', () => {
  const task = appendRuntimeCapabilityAndPlanningContext('# T\n', 'temp/tasks/fix/x', null, null);
  assert.match(task, /## Runtime capability proof plan/);
  assert.match(task, /nothing to lease/);
  assert.match(task, /prepared runtime is the authorized proof resource/);
  assert.doesNotMatch(task, /runtime\.capability\.acquire/);
  assert.doesNotMatch(task, /runtime\.capability\.list/);
  assert.match(task, /temp\/tasks\/fix\/x\/inputs\/runtime-capability-catalog\.json/);
  assert(task.indexOf('Runtime capability proof plan') < task.indexOf('Related planning context'));
  const empty = appendRuntimeCapabilityAndPlanningContext('# T\n', 'temp/tasks/fix/x', {}, null);
  assert.match(empty, /nothing to lease/);
});

test('writePreviousReviewInputs freezes reusable review context as JSON and a concise brief', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'previous-review-inputs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'inputs'), { recursive: true });

  const written = await writePreviousReviewInputs(dir, {
    repeatReviewContext: {
      version: 1,
      chainId: 'chain-1',
      generation: 2,
      priorRunId: 'prior-run',
      priorFamilyId: 'family-1',
      repository: 'owner/repo',
      prNumber: 42,
      priorReviewedHeadSha: 'prior-head',
      currentHeadSha: 'current-head',
      verdict: 'request changes',
      unresolvedFindings: [{ file: 'src/a.ts', line: 7, description: 'Fix this.' }],
      artifactRefs: [{ path: 'artifacts/review.md', purpose: 'review' }],
      farmslotEvidenceRefs: [{ path: 'artifacts/recipe.json', purpose: 'recipe proof' }],
      mode: 'warm',
      validationDepth: 'static-code',

      priorGenerations: [],
    },
  });

  assert.deepEqual(written, [PREVIOUS_REVIEW_JSON_INPUT, PREVIOUS_REVIEW_MD_INPUT]);
  const json = JSON.parse(await readFile(path.join(dir, PREVIOUS_REVIEW_JSON_INPUT), 'utf-8'));
  assert.equal(json.currentHeadSha, 'current-head');
  const markdown = await readFile(path.join(dir, PREVIOUS_REVIEW_MD_INPUT), 'utf-8');
  assert.match(markdown, /Review mode: warm/);
  assert.match(markdown, /src\/a\.ts:7 — Fix this\./);
  assert.match(markdown, /artifacts\/recipe\.json/);
});

test('explicit COLD omits retained WARM input artifacts', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cold-review-inputs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual(
    await writePreviousReviewInputs(dir, {
      reviewMode: 'cold',
      repeatReviewContext: { mode: 'warm' } as Run['repeatReviewContext'],
    }),
    [],
  );
  await assert.rejects(readFile(path.join(dir, PREVIOUS_REVIEW_JSON_INPUT)), { code: 'ENOENT' });
});

test('writeStaticReviewInstructionInputs freezes configured project guidance without prepare', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'static-review-instructions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtures = path.join(dir, 'fixtures');
  await mkdir(path.join(fixtures, 'runtime'), { recursive: true });
  await writeFile(path.join(fixtures, 'runtime/domain-rules.md'), '# Domain rules\n', 'utf-8');

  const written = await writeStaticReviewInstructionInputs(
    dir,
    {
      projectName: 'farm-a',
      projectConfig: path.join(dir, 'project.json'),
      projectFixturesDir: fixtures,
      projectTemplatesDir: path.join(dir, 'templates'),
      projectJson: { static_review: { instruction_files: ['runtime/domain-rules.md'] } },
      runtimeDir: '.agent',
      artifactDir: '.task',
      recipeDir: '.agent/recipes',
    },
    { flowType: 'review-pr', reviewValidationDepth: 'static-code' },
  );

  assert.deepEqual(written, [`${STATIC_REVIEW_INSTRUCTIONS_DIR}/runtime/domain-rules.md`]);
  assert.equal(await readFile(path.join(dir, written[0]!), 'utf-8'), '# Domain rules\n');
});

test('QA collision prefixes match sanitized task names without changing eval identity', () => {
  const title = "Daily 'quoted' $(printf qa); changes";
  const prefix = buildTaskFolderPrefix(title, null, 'qa');
  assert.match(prefix, /^[a-z0-9-]+$/);
  const folder = `${prefix}0916-010101`;
  assert.deepEqual(findTaskDirCollisions([folder, 'unrelated-0916-010101'], title, null, 'qa'), [
    folder,
  ]);
  assert.equal(buildTaskFolderPrefix('dataset.v1_case-2', null, 'eval'), 'dataset.v1_case-2-');
});

test('buildTaskFolderPrefix keeps production collisions ticket-scoped', () => {
  assert.equal(buildTaskFolderPrefix('PROJ-1234'), 'proj-1234-');
});

test('buildTaskFolderPrefix makes comparison collisions variant-aware', () => {
  assert.equal(buildTaskFolderPrefix('PROJ-1234', 'claude'), 'proj-1234-claude-');
  assert.equal(buildTaskFolderPrefix('PROJ-1234', 'codex'), 'proj-1234-codex-');
});

test('findTaskDirCollisions allows comparison siblings with different variants', () => {
  const entries = [
    'proj-1234-claude-0415-1000',
    'proj-1234-codex-0415-1001',
    'proj-1234-0415-1002',
  ];
  assert.deepEqual(findTaskDirCollisions(entries, 'PROJ-1234', 'claude'), [
    'proj-1234-claude-0415-1000',
  ]);
  assert.deepEqual(findTaskDirCollisions(entries, 'PROJ-1234', 'codex'), [
    'proj-1234-codex-0415-1001',
  ]);
  assert.deepEqual(findTaskDirCollisions(entries, 'PROJ-1234'), entries);
});

test('buildTemplateProvenance hashes the source template content', async () => {
  const provenance = await buildTemplateProvenance({
    flowType: 'fix-bug',
    project: 'farm',
    templatePath: '/tmp/project/templates/worker/fix-bug.md',
    templateName: 'fix-bug.md',
    templateContent: '# Worker\n',
    projectRepoPath: '/tmp/not-a-git-repo',
    renderedAt: '2026-05-11T00:00:00.000Z',
  });
  assert.equal(provenance.kind, 'task-template');
  assert.equal(provenance.taskProfile, 'fix-bug');
  assert.equal(provenance.contentHash.length, 64);
  assert.equal(provenance.source, 'current-project');
});

function makeRun(ticket: string, variant: string): Run {
  return {
    id: `run-${variant}`,
    familyId: 'family-int',
    parentRunId: null,
    familyRootTicketOrPr: ticket,
    lane: 'comparison',
    variant,
    flowType: 'dev',
    mode: 'interactive',
    status: 'writing-task',
    project: 'farmslot-farm',
    ticketOrPr: ticket,
    slotId: 'demo-ff-1',
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'sonnet',
      runner: 'fake',
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ticketData: {
      source: 'manual',
      title: ticket,
      description: '',
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
  };
}

function makeArtifactOnlyReplayRun(): Pick<
  Run,
  'completionPolicy' | 'flowType' | 'lane' | 'startRef' | 'engineState'
> {
  return {
    flowType: 'dev',
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    startRef: {
      requestedRef: 'd093245718bfceacefaa4c7961799cc86fc9d1a8',
      source: { kind: 'manual' },
    },
    engineState: {
      evalExperiment: {
        capGroupId: undefined,
        suiteId: undefined,
        experimentId: 'experiment-test',
        experimentKey: 'experiment-key-test',
        experimentManifestPath: '/tmp/experiment.json',
        packagePath: '/tmp/candidate.result-package.json',
        candidateStrategyFingerprint: 'abc123',
        trialId: 'trial-test',
      },
    },
  };
}

function makeArtifactOnlyReplayRunWithoutStartRef(): Pick<
  Run,
  'completionPolicy' | 'flowType' | 'lane' | 'startRef' | 'engineState'
> {
  return {
    flowType: 'fix-bug',
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    startRef: undefined,
    engineState: undefined,
  };
}

const PUBLISHING_DEV_TEMPLATE_SHAPE = `# Worker: Dev

## Task

\`\`\`
BRANCH: replay-branch
PR_NUMBER:
REPO: /tmp/repo
\`\`\`

- [ ] **3. Resolve branch and PR number:**
  - **If PR_NUMBER is set** — confirm you are on branch.
  - **If PR_NUMBER is empty** — create the branch and draft PR:
    \`\`\`bash
    cd /tmp/repo
    git checkout -b replay-branch
    git push -u origin replay-branch
    unset GH_TOKEN && gh pr create --draft --base main --head replay-branch --title "feat: replay" --body "WIP"
    \`\`\`
    Update \`PR_NUMBER:\` in the Task block above with the PR number from output.

- [ ] **25. HUMAN GATE — Present report, PR description, and final diff:**
  **STOP and wait for commit/push approval.**

- [ ] **26. On approval — commit, push, update PR:**
  \`\`\`bash
  git push origin replay-branch
  unset GH_TOKEN && gh pr edit <PR_NUMBER> --body-file /tmp/report.md
  \`\`\`
  Write completion signal:
  \`\`\`bash
  /tmp/task/mark complete --mark-last
  \`\`\`
`;

const SIMPLE_PUBLISHING_DEV_TEMPLATE_SHAPE = `# Worker: Feature — PROJ-1

## Task

\`\`\`text
BRANCH: replay-branch
TASK_DIR: /tmp/task
\`\`\`

## Checklist

- [ ] **4. Create branch** — \`git checkout -b replay-branch\`
- [ ] **11. Commit** — atomic commit following the repo protocol.
- [ ] **12. Push and create draft PR** — \`git push -u origin replay-branch\`, create PR referencing PROJ-1.
- [ ] **13. Write report and signal** — create \`/tmp/task/artifacts/report.md\`, then run \`/tmp/task/mark complete --mark-last\`.
`;

// Mobile dev-interactive shape: the approval step is followed directly by the
// next step heading, with no "Write completion signal:" sentence in between.
const NEXT_STEP_PUBLISHING_DEV_TEMPLATE_SHAPE = `# Worker: Dev

## Task

\`\`\`text
BRANCH: replay-branch
TASK_DIR: /tmp/task
\`\`\`

## Checklist

- [ ] **29. On approval — commit, push, update PR:**
  \`\`\`bash
  git add -- path/to/feature-file && git commit -m "feat(perps): summary"
  git push origin replay-branch
  unset GH_TOKEN && gh pr edit <PR_NUMBER> --body-file /tmp/task/artifacts/pr-body.md
  \`\`\`
- [ ] **30. Write \`/tmp/task/artifacts/learnings.md\`** — 3–5 bullets.

- [ ] **31. Signal completion**:
  \`\`\`bash
  /tmp/task/mark complete --mark-last
  \`\`\`
`;

function applyReplayForRun(
  markdown: string,
  run: Parameters<typeof artifactOnlyReplayForRun>[0],
  taskBlockSource?: string,
): string {
  return applyArtifactOnlyTaskPolicy(markdown, artifactOnlyReplayForRun(run), taskBlockSource);
}

const FORBIDDEN_PUBLISH_SNIPPETS = [
  /\bgh\s+pr\s+create\b/i,
  /\bgh\s+pr\s+edit\b/i,
  /\bgh\s+pr\s+comment\b/i,
  /\bgh\s+pr\s+merge\b/i,
  /\bgit\s+push\b/i,
  /create the branch and draft PR/i,
  /commit\/push approval/i,
  /On approval — commit, push, update PR/i,
];

test('artifact-only task guard rejects push and publication variants', () => {
  assert.throws(
    () => assertArtifactOnlyTaskGuard('git push --set-upstream origin branch'),
    /forbidden git push instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('git push -f origin branch'),
    /forbidden git push instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Commit and push after validation.'),
    /forbidden commit-and-push instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Publish branch for review.'),
    /forbidden branch publication instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Do not skip validation, then git push origin branch.'),
    /forbidden git push instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Do not skip verification and git push origin branch.'),
    /forbidden git push instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Do not forget to git push origin branch.'),
    /forbidden git push instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard("Don't forget to open a PR when done."),
    /forbidden open-PR instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Never forget to publish the branch.'),
    /forbidden branch publication instruction/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Never run gh pr create unless reviewers approve.'),
    /forbidden GitHub PR creation command/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Never run gh pr create, unless reviewers approve.'),
    /forbidden GitHub PR creation command/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Never run gh pr create: except when reviewers approve.'),
    /forbidden GitHub PR creation command/,
  );
  assert.throws(
    () => assertArtifactOnlyTaskGuard('Never run gh pr create — unless reviewers approve.'),
    /forbidden GitHub PR creation command/,
  );
  assert.doesNotThrow(() =>
    assertArtifactOnlyTaskGuard('Do not git push --set-upstream origin branch.'),
  );
  assert.doesNotThrow(() => assertArtifactOnlyTaskGuard('Never run gh pr create.'));
  assert.doesNotThrow(() =>
    assertArtifactOnlyTaskGuard('Never mark ready until the human approves.'),
  );
  assert.doesNotThrow(() => assertArtifactOnlyTaskGuard('Must not git push when asked.'));
  assert.doesNotThrow(() =>
    assertArtifactOnlyTaskGuard('You must not allow worker to mark ready.'),
  );
});

test('artifact-only task policy strips dev publishing instructions from replay tasks', () => {
  assert.throws(() => assertArtifactOnlyTaskGuard(PUBLISHING_DEV_TEMPLATE_SHAPE), /forbidden/);

  const safe = applyReplayForRun(PUBLISHING_DEV_TEMPLATE_SHAPE, makeArtifactOnlyReplayRun());

  assert.match(safe, /Artifact-only replay guardrails/);
  assert.match(safe, /artifact-only comparison replay/);
  assert.match(safe, /Ignore injected recipe-harness overlay paths/);
  assert.match(safe, /scripts\/perps\/agentic/);
  assert.match(safe, /no remote pushes, no GitHub PR CLI mutations/);
  assert.match(safe, /Leave `PR_NUMBER:` empty/);
  for (const forbidden of FORBIDDEN_PUBLISH_SNIPPETS) {
    assert.doesNotMatch(safe, forbidden);
  }
  assert.doesNotThrow(() => assertArtifactOnlyTaskGuard(safe));
});

test('artifact-only task policy rewrites an approval step followed directly by the next step', () => {
  assert.throws(
    () => assertArtifactOnlyTaskGuard(NEXT_STEP_PUBLISHING_DEV_TEMPLATE_SHAPE),
    /forbidden/,
  );

  const safe = applyReplayForRun(
    NEXT_STEP_PUBLISHING_DEV_TEMPLATE_SHAPE,
    makeArtifactOnlyReplayRun(),
  );

  assert.match(
    safe,
    /\*\*29\. Artifact-only completion — commit locally and leave local evidence only:\*\*/,
  );
  assert.match(safe, /Conventional Commit/i);
  assert.match(safe, /sourceDirty=false/);
  assert.match(safe, /\*\*30\. Write `\/tmp\/task\/artifacts\/learnings\.md`\*\*/);
  assert.match(safe, /\*\*31\. Signal completion\*\*/);
  assert.match(safe, /mark complete --mark-last/);
  for (const forbidden of FORBIDDEN_PUBLISH_SNIPPETS) {
    assert.doesNotMatch(safe, forbidden);
  }
  assert.doesNotThrow(() => assertArtifactOnlyTaskGuard(safe));
});

test('artifact-only task policy strips simple dev publishing checklist shapes', () => {
  assert.throws(
    () => assertArtifactOnlyTaskGuard(SIMPLE_PUBLISHING_DEV_TEMPLATE_SHAPE),
    /forbidden/,
  );

  const safe = applyReplayForRun(SIMPLE_PUBLISHING_DEV_TEMPLATE_SHAPE, makeArtifactOnlyReplayRun());

  assert.match(safe, /Artifact-only replay guardrails/);
  assert.match(safe, /publication instruction removed/);
  for (const forbidden of FORBIDDEN_PUBLISH_SNIPPETS) {
    assert.doesNotMatch(safe, forbidden);
  }
  assert.doesNotThrow(() => assertArtifactOnlyTaskGuard(safe));
});

test('artifact-only task policy rewrites replay baseline guidance without changing normal dispatch', () => {
  const template = [
    '# Worker: Fix Bug',
    '',
    '## Task',
    '',
    '```text',
    'BRANCH: replay-branch',
    'REPO: /tmp/repo',
    '```',
    '',
    '- Confirm you are on branch `replay-branch` in `/tmp/repo`, or create it from `main` if needed.',
    '```bash',
    "git diff main...HEAD -- ':!*.test.ts'",
    'git log main..HEAD --oneline',
    'git log HEAD..main --oneline',
    '```',
  ].join('\n');
  const normal = applyReplayForRun(template, {
    flowType: 'fix-bug',
    lane: 'production',
    completionPolicy: undefined,
    startRef: undefined,
    engineState: undefined,
  });
  assert.equal(normal, template);

  const safe = applyReplayForRun(template, {
    flowType: 'fix-bug',
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    startRef: { requestedRef: 'base-request', source: { kind: 'manual' }, resolvedSha: 'abc123' },
    engineState: undefined,
  });

  assert.match(safe, /do not use `main` as the comparison baseline/);
  assert.match(safe, /git diff abc123/);
  assert.match(safe, /git log abc123\.\.HEAD/);
  assert.match(safe, /git log HEAD\.\.abc123/);
  assert.doesNotMatch(safe, /git diff main\.\.\.HEAD/);
  assert.doesNotMatch(safe, /git log main\.\.HEAD/);
  assert.doesNotMatch(safe, /create it from `main` if needed/);
});

test('artifact-only task policy strips publishing instructions without startRef', () => {
  const template = [
    '# Worker: Bugfix',
    '',
    '- Resolve locally.',
    '- Do **not** run `git push`, `gh pr create`, `gh pr edit`, or `gh pr comment`.',
    '- If everything passes, create a draft PR.',
  ].join('\n');

  const safe = applyReplayForRun(template, makeArtifactOnlyReplayRunWithoutStartRef());

  // This assertion used to require the `selected reference/base` placeholder,
  // which is what eval run 9317844e shipped into TASK.md and what sent its
  // worker searching git history for that ref.
  assert.doesNotMatch(safe, /selected reference\/base/);
  assert.match(safe, /No replay base was recorded for it/);
  assert.doesNotMatch(safe, /Ignore injected recipe-harness overlay paths/);
  assert.doesNotMatch(safe, /gh pr create/i);
  assert.doesNotMatch(safe, /git push/i);
  assert.doesNotMatch(safe, /create a draft PR/i);
  assert.doesNotThrow(() => assertArtifactOnlyTaskGuard(safe));
});

// With no base to name, the guardrails forbid `main` as the baseline, so the
// template's own main-relative commands must be rewritten too — otherwise the
// task tells the worker to use the baseline the preamble just ruled out.
test('artifact-only task policy leaves no main-relative comparison without a base', () => {
  const template = [
    '# Worker: Bugfix',
    '',
    'Inspect `git diff main...HEAD`.',
    'Read `git log main..HEAD`.',
    '- Resolve locally.',
  ].join('\n');

  const safe = applyReplayForRun(template, makeArtifactOnlyReplayRunWithoutStartRef());

  assert.doesNotMatch(safe, /git diff main/);
  assert.doesNotMatch(safe, /git log main/);
  assert.match(safe, /No replay base was recorded for it/);
  assert.doesNotThrow(() => assertArtifactOnlyTaskGuard(safe));
});

test('writeTaskFile allows comparison siblings with different variants', async (t) => {
  const ticket = `PROJ-${Date.now()}`;
  const runA = makeRun(ticket, 'claude');
  const runB = makeRun(ticket, 'codex');

  let taskA = '';
  let taskB = '';
  t.after(async () => {
    const dirs = [taskA, taskB].filter(Boolean).map((p) => path.dirname(p));
    for (const dir of dirs) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  taskA = await writeTaskFixture(runA);
  taskB = await writeTaskFixture(runB);

  assert.notEqual(taskA, taskB);
  assert.match(taskA, /claude-/);
  assert.match(taskB, /codex-/);
  const provenance = (await readProvenance(taskA)) as {
    contentHash?: string;
    templateName?: string;
  };
  assert.equal(provenance.templateName, 'dev-interactive.md');
  assert.equal(typeof provenance.contentHash, 'string');
  await access(path.join(path.dirname(taskA), CHECKLIST_MARKER_INPUT));
  // No manifest: absent means CHECKLIST.md + SIGNAL.json; only a role switch writes one.
  await assert.rejects(access(path.join(path.dirname(taskA), 'checklist-target.json')));
  // handoff.json describes the run in the shape a skill task dir uses.
  const handoff = JSON.parse(
    await readFile(path.join(path.dirname(taskA), 'inputs', 'handoff.json'), 'utf-8'),
  ) as { surface: string; taskDocument: string; flow: string; task: { sourceKind: string } };
  assert.equal(handoff.surface, 'farmslot');
  assert.equal(handoff.taskDocument, 'TASK.md');
  assert.equal(handoff.flow, 'dev');
  assert.equal(handoff.task.sourceKind, 'text');
});

test('an eval trial with review disabled is written as unattended', async (t) => {
  let attended = '';
  let unattended = '';
  t.after(async () => {
    for (const file of [attended, unattended].filter(Boolean)) {
      await rm(path.dirname(file), { recursive: true, force: true });
    }
  });

  // Run 8cb5aea2 stalled because a refused completion waited for a human in a
  // batch nobody was watching. `review: false` is the batch saying so.
  const blind = makeRun(`UNATTENDED-${Date.now()}`, 'claude');
  blind.engineState = {
    evalExperiment: {
      review: false,
      experimentId: 'experiment-unattended',
      experimentKey: 'experiment-key-unattended',
      experimentManifestPath: '/tmp/experiment.json',
      packagePath: '/tmp/candidate.result-package.json',
      candidateStrategyFingerprint: 'abc123',
      trialId: 'trial-unattended',
    },
  };
  unattended = await writeTaskFixture(blind);
  const blindContract = JSON.parse(
    await readFile(
      path.join(path.dirname(unattended), 'inputs', 'worker-terminal-contract.json'),
      'utf-8',
    ),
  ) as { unattendedCompletion?: boolean };
  assert.equal(blindContract.unattendedCompletion, true);

  // Every other run keeps its gate, so its refusals reach the person who owns it.
  attended = await writeTaskFixture(makeRun(`ATTENDED-${Date.now()}`, 'codex'));
  const attendedContract = JSON.parse(
    await readFile(
      path.join(path.dirname(attended), 'inputs', 'worker-terminal-contract.json'),
      'utf-8',
    ),
  ) as { unattendedCompletion?: boolean };
  assert.equal(attendedContract.unattendedCompletion, undefined);
});

test('mark shim records the slot-synced engine and honours FARMSLOT_MARK_CMD', async (t) => {
  let taskFile = '';
  t.after(async () => {
    if (taskFile) await rm(path.dirname(taskFile), { recursive: true, force: true });
  });
  taskFile = await writeTaskFixture(makeRun('MARK-1234', 'claude'));
  const markPath = path.join(path.dirname(taskFile), CHECKLIST_MARKER_INPUT);
  const marker = await readFile(markPath, 'utf-8');
  assert.equal((await stat(markPath)).mode & 0o755, 0o755);
  // One recorded default (the operator checkout's engine for a local slot), one env override.
  assert.match(
    marker,
    /exec \$\{FARMSLOT_MARK_CMD:-node "[^}]*packages\/agent-runtime\/scripts\/mark-checklist-step\.cjs"\} "\$DIR" "\$@"/,
  );
  assert.doesNotMatch(marker, /FARMSLOT_AGENT_BIN|command -v farmslot-agent|exit 127/);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'markwrap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'stub.sh');
  // "$3" is the task dir: the override is the whole command line, so
  // `checklist mark` precede the shim's own "$DIR" "$@".
  await writeFile(stub, '#!/usr/bin/env bash\nprintf "%s\\n" "$*" > "$3/stub.out"\n', {
    mode: 0o755,
  });
  const r = spawnSync('bash', [markPath, 'N'], {
    encoding: 'utf-8',
    env: { ...process.env, FARMSLOT_MARK_CMD: `${stub} checklist mark` },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    await readFile(path.join(path.dirname(taskFile), 'stub.out'), 'utf-8'),
    `checklist mark ${path.dirname(taskFile)} N\n`,
  );
});

test('renderCommentSummary returns placeholder when no rows — worker still re-fetches', () => {
  const out = renderCommentSummary([]);
  assert.match(out, /No human or unresolved bot comments/);
  assert.match(out, /step 4/);
});

test('renderCommentSummary tables issue + review rows with file:line for review entries', () => {
  const rows: CommentRow[] = [
    {
      source: 'issue',
      author: 'geositta',
      body: 'Testing this branch and main and have an issue with back button',
      createdAt: '2026-04-28T00:22:43Z',
    },
    {
      source: 'review',
      id: 9,
      author: 'cursor[bot]',
      body: 'Placeholder min $10 shown misleadingly',
      path: 'ui/components/foo.tsx',
      line: 352,
      createdAt: '2026-04-22T10:35:01Z',
    },
  ];
  const out = renderCommentSummary(rows);
  assert.match(out, /\| issue \| geositta \| conversation \| Testing this branch/);
  assert.match(
    out,
    /\| review \| cursor\[bot\] \| ui\/components\/foo\.tsx:352 \| Placeholder min \$10/,
  );
});

test('renderCommentSummary collapses whitespace so multi-line bodies stay one row', () => {
  const rows: CommentRow[] = [
    { source: 'issue', author: 'a', body: 'line one\nline two\n\nline three' },
  ];
  const out = renderCommentSummary(rows);
  assert.match(out, /\| line one line two line three \|/);
});

test('renderCommentSummary truncates beyond COMMENT_SUMMARY_MAX_ROWS and notes the omission', () => {
  const rows: CommentRow[] = Array.from({ length: COMMENT_SUMMARY_MAX_ROWS + 5 }, (_, i) => ({
    source: 'issue' as const,
    author: `u${i}`,
    body: `body${i}`,
  }));
  const out = renderCommentSummary(rows);
  assert.match(out, /5 more comment\(s\) omitted/);
  assert.match(out, /\| u0 \|/);
  assert.equal(out.includes('| u' + (COMMENT_SUMMARY_MAX_ROWS + 4) + ' |'), false);
});

test('isBotAuthor flags [bot] suffix and Bot user type', () => {
  assert.equal(isBotAuthor({ author: 'cursor[bot]' }), true);
  assert.equal(isBotAuthor({ author: 'examplebotv2[bot]' }), true);
  assert.equal(isBotAuthor({ author: 'github-actions[bot]' }), true);
  assert.equal(isBotAuthor({ author: 'someuser', userType: 'Bot' }), true);
  assert.equal(isBotAuthor({ author: 'geositta' }), false);
  assert.equal(isBotAuthor({ author: 'deeeed', userType: 'User' }), false);
});

test('renderCommentSummary drops bot issue rows but keeps bot review rows (cursor[bot] flags real findings)', () => {
  const rows: CommentRow[] = [
    { source: 'issue', author: 'examplebotv2[bot]', body: 'Builds ready [abc123]' },
    {
      source: 'issue',
      author: 'github-actions[bot]',
      body: 'CLA Signature Action: All authors signed',
    },
    { source: 'issue', author: 'geositta', body: 'Back button broken on this branch' },
    {
      source: 'review',
      author: 'cursor[bot]',
      body: 'Placeholder min $10 misleadingly shown',
      path: 'ui/foo.tsx',
      line: 42,
    },
    {
      source: 'review',
      author: 'deeeed',
      body: 'Fixed in commit X',
      path: 'ui/foo.tsx',
      line: 42,
    },
  ];
  const out = renderCommentSummary(rows);
  assert.equal(out.includes('examplebotv2[bot]'), false);
  assert.equal(out.includes('github-actions[bot]'), false);
  assert.match(out, /\| issue \| geositta \| conversation \| Back button broken/);
  assert.match(out, /\| review \| cursor\[bot\] \| ui\/foo\.tsx:42 \| Placeholder/);
  assert.match(out, /\| review \| deeeed \| ui\/foo\.tsx:42 \| Fixed/);
  assert.match(out, /2 bot-issue comment\(s\) hidden from preview/);
});

test('renderCommentSummary all-bot-issues edge case prompts worker to consult pr-comments.json', () => {
  const rows: CommentRow[] = [
    { source: 'issue', author: 'examplebotv2[bot]', body: 'Builds ready' },
    { source: 'issue', author: 'sonarqubecloud[bot]', body: 'Quality Gate passed' },
  ];
  const out = renderCommentSummary(rows);
  assert.match(out, /All 2 fetched comment\(s\) were bot-issue noise/);
  assert.match(out, /pr-comments\.json/);
});

test('formatPrTitleSuffix normalizes the configured human gate suffix', () => {
  assert.equal(formatPrTitleSuffix('[NOT-READY]'), ' [NOT-READY]');
  assert.equal(formatPrTitleSuffix(' [NOT-READY]  '), ' [NOT-READY]');
  assert.equal(formatPrTitleSuffix(''), '');
  assert.equal(formatPrTitleSuffix(undefined), '');
});

test('blind task generation publishes the contained browser CDP port', async (t) => {
  const run = makeRun('BLIND-CDP', 'contained-browser');
  run.project = legacyProject;
  run.engineState = makeArtifactOnlyReplayRun().engineState;
  run.engineState!.evalExperiment!.blind = {
    version: 1,
    baseSha: 'a'.repeat(40),
    problemDigest: 'problem',
    referenceCommits: [],
    referencePatchId: 'reference',
    forbiddenInputs: [],
    isolation: {
      slotId: run.slotId!,
      slotEpoch: 1,
      capsulePath: '/synthetic/capsule',
      browserCdpPort: 19444,
      verifiedAt: '2026-11-12T00:00:00Z',
    },
  };
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
  });
  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
  const task = await readFile(taskPath, 'utf8');
  assert.match(task, /^CDP_PORT: 19444$/mu);
  // Capsule workers carry the farm's isolation rules too, once.
  assert.equal(task.split('## Blind eval isolation').length, 2);
  assert.match(
    task,
    /## Blind eval isolation\n\nThis run is an isolated blind eval task\. /,
    'skills key on this opening sentence',
  );
  for (const rule of [
    'sibling `*-ref/` checkout or any other product repository',
    '`MM_HARNESS_REF_*`',
    '`mm-harness config get references.*`',
    '/tmp/capture-helper-*',
    '`pkill`',
    '`kill`',
  ])
    assert.ok(task.includes(rule), rule);
});

// L18: the brief said "No commits" while the guardrails and checklist asked for a local commit.
for (const flowType of ['dev', 'fix-bug'] as const) {
  test(`a blind ${flowType} trial is written with one no-commit rule and no commit step`, async (t) => {
    const taskPaths: string[] = [];
    t.after(async () => {
      for (const file of taskPaths) await rm(path.dirname(file), { recursive: true, force: true });
    });
    const problem = 'Users commit the draft twice. No commits, pushes or publication.';
    const write = async (blind: boolean) => {
      const run = makeRun(`NO-COMMIT-${flowType}-${blind}`, `no-commit-${blind}`);
      Object.assign(run, makeArtifactOnlyReplayRun(), {
        project: legacyProject,
        flowType,
        mode: 'autonomous',
        ticketData: { ...run.ticketData!, description: problem },
      });
      if (blind)
        run.engineState!.evalExperiment!.blind = {
          version: 1,
          executionPolicy: 'normal-slot',
          baseSha: 'a'.repeat(40),
          problemDigest: 'problem',
          referenceCommits: [],
          referencePatchId: 'reference',
          forbiddenInputs: [],
        };
      const file = await writeTaskFixture(run, { skipCollisionCheck: true });
      taskPaths.push(file);
      const read = (name: string) => readFile(path.join(path.dirname(file), name), 'utf8');
      const contract: WorkerTerminalContractDocument = JSON.parse(
        await read('inputs/worker-terminal-contract.json'),
      );
      return { task: await read('TASK.md'), checklist: await read('CHECKLIST.md'), contract };
    };

    const blind = await write(true);
    assert.ok(blind.task.includes(problem), 'the problem text is quoted unchanged');
    assert.equal(blind.contract.uncommittedOutput, true);
    assert.ok(blind.task.includes(BLIND_EVAL_NO_COMMIT_RULE));
    assert.match(blind.checklist, /\*\*\d+\. Leave the change uncommitted\*\*/);
    for (const text of [blind.task.replace(problem, ''), blind.checklist]) {
      assert.doesNotMatch(
        text.replaceAll(BLIND_EVAL_NO_COMMIT_RULE, ''),
        /conventional commit|git commit|\bcommit\*\*|commit (?:the|your|all|it)\b|commit (?:\w+ )?locally|local commit|sourceDirty=false/i,
      );
    }

    // Other artifact-only comparison replays still commit locally.
    const replay = await write(false);
    assert.match(replay.task, /Commit your changes locally .* Conventional Commit/);
    assert.match(replay.checklist, /\*\*\d+\. Commit\*\*/);
    assert.equal('uncommittedOutput' in replay.contract, false);
  });
}

test('a project variable cannot carry a reference checkout into a blind brief', async (t) => {
  const { invalidateProjectVarsCache } = await import('@farmslot/slot-config');
  const configFile = path.join(legacyPack, 'project.json');
  // The two runs below render the interactive and the autonomous template.
  const templates = ['dev-interactive.md', 'dev.md'].map((name) =>
    path.join(legacyPack, 'templates/worker', name),
  );
  const [config, ...originals] = await Promise.all(
    [configFile, ...templates].map((file) => readFile(file, 'utf8')),
  );
  const taskPaths: string[] = [];
  t.after(async () => {
    await writeFile(configFile, config);
    for (const [index, file] of templates.entries()) await writeFile(file, originals[index]!);
    invalidateProjectVarsCache(legacyProject);
    for (const file of taskPaths) await rm(path.dirname(file), { recursive: true, force: true });
  });
  const parsed = JSON.parse(config);
  parsed.reference_repos = { mobile: { local_name: 'fixture-reference-ref' } };
  parsed.vars = { ...parsed.vars, compare_command: 'diff {{mobile_repo}}/src src' };
  await writeFile(configFile, JSON.stringify(parsed));
  for (const [index, file] of templates.entries())
    await writeFile(file, `${originals[index]}\nCOMPARE: {{compare_command}}\n`);
  invalidateProjectVarsCache(legacyProject);
  for (const blind of [false, true]) {
    const run = makeRun(`REF-VAR-${blind}`, 'reference-var');
    run.project = legacyProject;
    if (blind) {
      run.engineState = makeArtifactOnlyReplayRun().engineState;
      run.engineState!.evalExperiment!.blind = {
        version: 1,
        executionPolicy: 'normal-slot',
        baseSha: 'a'.repeat(40),
        problemDigest: 'problem',
        referenceCommits: [],
        referencePatchId: 'reference',
        forbiddenInputs: [],
      };
    }
    const taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
    taskPaths.push(taskPath);
    // Interactive runs render their template into a separate checklist document.
    const documents = (await readdir(path.dirname(taskPath))).filter((name) =>
      name.endsWith('.md'),
    );
    const task = (
      await Promise.all(
        documents.map((name) => readFile(path.join(path.dirname(taskPath), name), 'utf8')),
      )
    ).join('\n');
    assert.match(
      task,
      blind ? /^COMPARE: diff \/src src$/mu : /^COMPARE: diff \S*fixture-reference-ref/mu,
    );
    if (blind) assert.ok(!task.includes('fixture-reference-ref'));
  }
});

test('blind eval worker inputs carry no PR number, URL, title or operator family id', async (t) => {
  // An operator family id can name the source PR; the worker must not learn it.
  const operatorFamily = 'family-pr-4821-sample-repo';
  const blindRun = makeRun('BLIND-FAMILY', 'blind-family');
  blindRun.project = legacyProject;
  blindRun.familyId = operatorFamily;
  blindRun.engineState = makeArtifactOnlyReplayRun().engineState;
  const source = {
    kind: 'merged-pr' as const,
    repo: 'example/repo',
    prNumber: 4821,
    url: 'https://github.com/example/repo/pull/4821',
    title: 'Apply the loyalty discount to fees (LOYAL-77)',
  };
  // Operator screens name the source; the stored run holds it while the task is written.
  const display = buildEvalRunDisplay(
    { caseId: 'loyalty-case', source, problemStatement: 'Fees ignore the discount.' },
    { label: 'operator-wave-9', blind: {} },
  );
  assert.equal(display.jiraKey, 'LOYAL-77');
  Object.assign(blindRun.engineState!.evalExperiment!, {
    display,
    blind: {
      version: 1,
      executionPolicy: 'normal-slot',
      baseSha: 'a'.repeat(40),
      problemDigest: 'problem',
      referenceCommits: [],
      referencePatchId: 'reference',
      forbiddenInputs: [],
    },
  });
  // The operator asked for a PR-bearing trial id; the worker-visible names stay opaque.
  blindRun.variant = candidateVariant('abcdef1234567890', 'pr-4821-retry');
  blindRun.branch = buildSmartBranch(
    'dev',
    'EVAL-0123456789AB',
    undefined,
    undefined,
    blindRun.variant,
  );
  const plainRun = makeRun('PLAIN-FAMILY', 'plain-family');
  plainRun.project = legacyProject;
  plainRun.familyId = operatorFamily;
  const written: string[] = [];
  t.after(async () => {
    for (const file of written) await rm(path.dirname(file), { recursive: true, force: true });
  });

  const blindTask = await writeTaskFixture(blindRun, { skipCollisionCheck: true });
  written.push(blindTask);
  const opaque = workerFamilyId(blindRun);
  assert.match(opaque, /^eval-family-[0-9a-f]{16}$/u);
  assert.match(await readFile(blindTask, 'utf8'), new RegExp(`^FAMILY_ID: ${opaque}$`, 'mu'));
  // The markers a blind trial forbids for a merged-PR source, plus the bare PR number,
  // checked by the same fail-closed audit a trial runs over every worker input file.
  const markers = referenceInputMarkers(
    {
      familyId: operatorFamily,
      packageId: 'package-reference',
      packageHash: 'hash-reference',
      diff: unavailableDiff('eval-diff-pending'),
      source,
    },
    '/eval/experiment.json',
    '/eval/reference.result-package.json',
  );
  const { caseId, caseLabel, sourceTitle, sourceUrl, jiraKey, trialLabel, taskSummary } = display;
  for (const shown of [caseId, caseLabel, sourceTitle, sourceUrl, jiraKey, trialLabel, taskSummary])
    markers.push(shown!);
  assert.ok(markers.includes('4821') && markers.includes('pr4821'));
  const audit = spawnSync(
    'bash',
    ['-c', buildBlindInputAuditCommand(path.dirname(blindTask), markers)],
    { encoding: 'utf8' },
  );
  assert.equal(audit.status, 0, audit.stderr);
  assertBlindWorkerSurfaces(
    {
      'task root': path.dirname(blindTask),
      branch: blindRun.branch,
      variant: blindRun.variant,
      ticket: blindRun.ticketOrPr,
    },
    markers,
  );

  // A normal run keeps its real family id.
  const plainTask = await writeTaskFixture(plainRun, { skipCollisionCheck: true });
  written.push(plainTask);
  assert.match(
    await readFile(plainTask, 'utf8'),
    new RegExp(`^FAMILY_ID: ${operatorFamily}$`, 'mu'),
  );
});

test('writeTaskFile renders selected template variant and leaves source template unchanged', async (t) => {
  const workerDir = path.join(legacyPack, 'templates', 'worker');
  const sourcePath = path.join(workerDir, 'dev.md');
  const variantPath = path.join(workerDir, 'dev-template-test.md');
  const source = await readFile(sourcePath, 'utf-8');
  const variantSource = `${source}\n\nTemplate version marker: {{TICKET}}\nTemplate family marker: {{FAMILY_ID}}\n`;
  await writeFile(variantPath, variantSource, 'utf-8');
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
    await rm(variantPath, { force: true });
  });

  const run = makeRun(`PROJ-${Date.now()}`, 'variant');
  run.project = legacyProject;
  run.executionTemplateId = 'dev/template-test';
  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });

  const rendered = await readFile(taskPath, 'utf-8');
  const checklist = await readFile(path.join(path.dirname(taskPath), 'CHECKLIST.md'), 'utf-8');
  const provenance = (await readProvenance(taskPath)) as {
    templateName?: string;
    templateVariant?: string | null;
    templateIsDefault?: boolean;
  };
  // The template renders into CHECKLIST.md; TASK.md is the generated task document.
  assert.match(checklist, /Template version marker: PROJ-/);
  assert.match(checklist, new RegExp(`Template family marker: ${run.familyId}`));
  assert.match(rendered, new RegExp(`FAMILY_ID: ${run.familyId}`));
  assert.doesNotMatch(rendered, /Template version marker/);
  assert.equal(await readFile(variantPath, 'utf-8'), variantSource);
  assert.equal(provenance.templateName, 'dev-template-test.md');
  assert.equal(provenance.templateVariant, 'template-test');
  assert.equal(provenance.templateIsDefault, false);
});

test('writeTaskFile implicitly renders dev-interactive template for interactive dev', async (t) => {
  const run = makeRun(`PROJ-${Date.now()}`, 'interactive-template');
  run.project = legacyProject;
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
  });

  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });

  const rendered = await readFile(taskPath, 'utf-8');
  const provenance = (await readProvenance(taskPath)) as {
    templateName?: string;
    templateSelectionSource?: string;
    templateSelectionReason?: string;
  };
  const checklist = await readFile(path.join(path.dirname(taskPath), 'CHECKLIST.md'), 'utf-8');
  assert.match(checklist, /Worker: Interactive Dev/);
  assert.match(rendered, /> Human-operated — pauses at HUMAN GATE steps for approval\./);
  assert.match(rendered, /## Waiting for an operator/);
  assert.match(rendered, /mark wait --who/);
  assert.match(rendered, /mark resume/);
  assert.equal(provenance.templateName, 'dev-interactive.md');
  assert.equal(provenance.templateSelectionSource, 'default');
  assert.match(provenance.templateSelectionReason ?? '', /configured-default/);
  for (const forbidden of FORBIDDEN_PUBLISH_SNIPPETS) {
    assert.doesNotMatch(rendered, forbidden);
    assert.doesNotMatch(checklist, forbidden);
  }
});

async function configurePrCompleteDefault(enabled: boolean): Promise<void> {
  const configFile = path.join(legacyPack, 'project.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  config.execution_templates.defaults = (config.execution_templates.defaults ?? []).filter(
    (entry: { when: { flow?: string } }) => entry.when.flow !== 'pr-complete',
  );
  if (enabled)
    config.execution_templates.defaults.push({
      when: { flow: 'pr-complete', runMode: 'interactive' },
      templateId: 'pr-complete/interactive',
    });
  await writeFile(configFile, JSON.stringify(config));
  const { invalidateProjectVarsCache } = await import('@farmslot/slot-config');
  invalidateProjectVarsCache(legacyProject);
}

test('writeTaskFile implicitly renders pr-complete-interactive template for interactive pr-complete', async (t) => {
  const workerDir = path.join(legacyPack, 'templates', 'worker');
  const variantPath = path.join(workerDir, 'pr-complete-interactive.md');
  await writeFile(
    variantPath,
    [
      '# Worker: Interactive PR-Complete',
      '',
      'PR: {{PR_NUMBER}}',
      'BRANCH: {{PR_BRANCH}}',
      'TASK_DIR: {{TASK_DIR}}',
      '',
      'Do not write terminal `SIGNAL.json`.',
      '',
    ].join('\n'),
    'utf-8',
  );
  await configurePrCompleteDefault(true);
  const run = makeRun('123', 'interactive-pr-complete');
  run.project = legacyProject;
  run.flowType = 'pr-complete';
  run.familyRootTicketOrPr = '123';
  run.branch = 'feature/pr-123';
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
    await configurePrCompleteDefault(false);
    await rm(variantPath, { force: true });
  });

  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });

  const rendered = await readFile(taskPath, 'utf-8');
  const provenance = (await readProvenance(taskPath)) as {
    templateName?: string;
    templateSelectionSource?: string;
    templateSelectionReason?: string;
  };
  const checklist = await readFile(path.join(path.dirname(taskPath), 'CHECKLIST.md'), 'utf-8');
  assert.match(checklist, /Worker: Interactive PR-Complete/);
  assert.match(rendered, /Interactive PR-complete handoff/);
  assert.doesNotMatch(rendered, /STATUS:/);
  assert.match(rendered, /Do \*\*not\*\* write a terminal `SIGNAL\.json`/);
  assert.equal(provenance.templateName, 'pr-complete-interactive.md');
  assert.equal(provenance.templateSelectionSource, 'default');
  assert.match(provenance.templateSelectionReason ?? '', /configured-default/);
});

test('writeTaskFile appends interactive PR-complete handoff to default template when variant is absent', async (t) => {
  const workerDir = path.join(legacyPack, 'templates', 'worker');
  const variantPath = path.join(workerDir, 'pr-complete-interactive.md');
  const previousVariant = await readFile(variantPath, 'utf-8').catch(() => null);
  await rm(variantPath, { force: true });
  const run = makeRun('456', 'interactive-pr-complete-default');
  run.project = legacyProject;
  run.flowType = 'pr-complete';
  run.mode = 'interactive';
  run.familyRootTicketOrPr = '456';
  run.branch = 'feature/pr-456';
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
    if (previousVariant != null) await writeFile(variantPath, previousVariant, 'utf-8');
  });

  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });

  const rendered = await readFile(taskPath, 'utf-8');
  const provenance = (await readProvenance(taskPath)) as {
    templateName?: string;
    templateSelectionSource?: string;
    templateSelectionReason?: string;
  };
  assert.match(rendered, /Interactive PR-complete handoff/);
  assert.doesNotMatch(rendered, /STATUS:/);
  assert.match(rendered, /Do \*\*not\*\* write a terminal `SIGNAL\.json`/);
  assert.equal(provenance.templateName, 'pr-complete.md');
  assert.equal(provenance.templateSelectionSource, 'default');
  assert.match(provenance.templateSelectionReason ?? '', /single-general-candidate/);
});

test('writeTaskFile fails loudly when explicit selected template disappears', async () => {
  const run = makeRun(`PROJ-${Date.now()}`, 'missing-template');
  run.project = legacyProject;
  run.executionTemplateId = 'dev/definitely-missing';
  await assert.rejects(() => writeTaskFixture(run, { skipCollisionCheck: true }), {
    code: 'missing-or-incompatible',
  });
});

test('interactive checklist is an execution plan, never the acceptance criteria', () => {
  const run = makeRun(`PROJ-${Date.now()}`, 'interactive-checklist');
  run.ticketData = {
    title: 'Argv transport',
    description: 'desc',
    acceptanceCriteria: [
      'A caller-derived value reaches the executed program as one literal argument',
      'No caller-derived value is interpolated into shell text at any inventoried site',
    ],
  } as Run['ticketData'];

  const checklist = checklistForInteractiveDev(run);

  // The regression: acceptance criteria are end-state assertions, not steps. Using
  // them left the worker with nothing markable and the operator unable to follow
  // progress — run 32909fa2 marked 0 of 11.
  for (const ac of run.ticketData?.acceptanceCriteria ?? []) {
    assert.ok(
      !checklist.includes(ac),
      `checklist must not contain acceptance criterion: ${ac.slice(0, 40)}`,
    );
  }
  assert.ok(checklist.length > 0);
  assert.match(checklist.join('\n'), /approach\.md/);
  assert.match(checklist.join('\n'), /HUMAN GATE/);
  assert.match(checklist.join('\n'), /\[DETERMINISTIC: ci\.local_check\]/);
  assert.doesNotMatch(checklist.join('\n'), /targeted tests, lint/);
});

test('lightweight interactive dev keeps the sidecar plan as CHECKLIST.md and the template in TASK.md', async (t) => {
  const run = makeRun(`PROJ-${Date.now()}`, 'lightweight-interactive');
  run.flowType = 'dev';
  run.mode = 'interactive';
  run.devInteractiveProfile = DEFAULT_DEV_INTERACTIVE_PROFILE;
  run.engineState = {
    ...(run.engineState ?? {}),
    interactiveDev: { checklist: ['Do the one thing', 'Then stop'] },
  } as Run['engineState'];
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
  });

  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
  const taskDir = path.dirname(taskPath);
  // The producer must not overwrite the operator-agreed plan the sidecar wrote.
  const checklist = await readFile(path.join(taskDir, 'CHECKLIST.md'), 'utf-8');
  assert.match(checklist, /^- \[ \] Do the one thing$/m);
  assert.match(checklist, /^- \[ \] Then stop$/m);
  assert.doesNotMatch(checklist, /Worker: Interactive Dev/);
  const rendered = await readFile(taskPath, 'utf-8');
  assert.match(rendered, /Worker: Interactive Dev/);
  assert.match(rendered, /## Waiting for an operator/);
  assert.match(rendered, /mark wait --who/);
  assert.match(rendered, /mark resume/);
  await assert.rejects(access(path.join(taskDir, 'checklist-target.json')));
  await access(path.join(taskDir, 'inputs', 'dev-intake.json'));
});

test('templated TASK.md renders acceptance criteria one bullet per criterion, like the split document', async (t) => {
  const run = makeRun(`PROJ-${Date.now()}`, 'lightweight-interactive-ac');
  run.flowType = 'dev';
  run.mode = 'interactive';
  run.devInteractiveProfile = DEFAULT_DEV_INTERACTIVE_PROFILE;
  run.engineState = {
    ...(run.engineState ?? {}),
    interactiveDev: { checklist: ['Do the one thing'] },
  } as Run['engineState'];
  run.ticketData = {
    ...(run.ticketData ?? {}),
    title: 'Fee preview',
    description: 'desc',
    acceptanceCriteria: ['Preview equals the charge.', 'Points match.\n- including the tooltip'],
  } as Run['ticketData'];
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
  });

  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
  const rendered = await readFile(taskPath, 'utf-8');
  const section = rendered.split('## Acceptance Criteria')[1]?.split('\n## ')[0] ?? '';
  assert.equal(
    section.trim(),
    '- Preview equals the charge.\n- Points match.\n  including the tooltip',
  );
});

test('an explicitly configured interactive checklist still wins', () => {
  const run = makeRun(`PROJ-${Date.now()}`, 'interactive-checklist-override');
  run.ticketData = {
    title: 'x',
    description: 'y',
    acceptanceCriteria: ['some criterion'],
  } as Run['ticketData'];
  run.engineState = {
    ...(run.engineState ?? {}),
    interactiveDev: { checklist: ['Do the one thing', 'Then stop'] },
  } as Run['engineState'];

  assert.deepEqual(checklistForInteractiveDev(run), ['Do the one thing', 'Then stop']);
});

test('the interactive checklist renders in the shape the schema parser reads', () => {
  // generateTaskSchema strips the FIRST bold group and discards the rest of the
  // line, so `**1.** Text` parses to a step named "1." with no label — which is
  // what Command Center rendered: eight numbers and no titles.
  const run = makeRun(`PROJ-${Date.now()}`, 'interactive-checklist-shape');
  const rendered = checklistForInteractiveDev(run)
    .map((item, index) => `- [ ] **${index + 1}. ${item}**`)
    .join('\n');
  const markdown = ['# Worker: Interactive Dev', '', '## Checklist', '', rendered, ''].join('\n');

  const schema = generateTaskSchema(markdown, 'dev');
  assert.equal(schema.totalSteps, checklistForInteractiveDev(run).length);
  const steps = schema.phases.flatMap((phase) => phase.steps);
  for (const step of steps) {
    assert.notEqual(step.name.trim(), `${step.index}.`, 'step lost its label');
    assert.ok(step.name.length > 4, `step ${step.index} has no meaningful name: ${step.name}`);
  }
  assert.match(steps[0].name, /Read the task/);
});

test('graph-linked backlog run renders a bounded Related planning context section', () => {
  const projection: PlanningContextProjection = {
    backlogItemId: 'bk_target',
    roadmapItemId: 'ri_ctx',
    roadmapTitle: 'Roadmap delivery lineage',
    roadmapSpecPath: '.roadmap/inbox/items/delivery-lineage.md',
    roadmapStage: 'promoted',
    workGraphId: 'wg_delivery',
    workNodeId: 'node_target',
    delivery: {
      roadmapItemId: 'ri_ctx',
      status: 'partial',
      backlogItemCount: 2,
      deliveredBacklogItemCount: 1,
      runFamilyCount: 1,
      prCount: 1,
      findingCount: 0,
    },
    relations: [
      {
        label: 'depends-on',
        direction: 'upstream',
        targetKind: 'backlog',
        targetId: 'bk_upstream',
        targetRef: 'MANUAL-000010',
        targetTitle: 'Protocol contract',
        targetStatus: 'done',
        specPath: '.backlog/specs/manual-000010.md',
        source: 'work-graph-edge',
        schedulerAuthority: true,
        reason: 'WorkGraph edge edge_dep (merged, blocks start, status satisfied).',
      },
      {
        label: 'blocks',
        direction: 'downstream',
        targetKind: 'backlog',
        targetId: 'bk_downstream',
        targetRef: 'MANUAL-000013',
        targetStatus: 'ready',
        specPath: '.backlog/specs/manual-000013.md',
        source: 'work-graph-edge',
        schedulerAuthority: true,
        reason: 'WorkGraph edge edge_next (family-done, blocks start, status pending).',
      },
      {
        label: 'promoted-sibling',
        direction: 'sibling',
        targetKind: 'backlog',
        targetId: 'bk_sibling',
        targetRef: 'MANUAL-000012',
        targetStatus: 'running',
        specPath: '.backlog/specs/manual-000012.md',
        source: 'roadmap-promotion',
        schedulerAuthority: false,
        reason: 'Shares roadmap parent ri_ctx.',
      },
    ],
    generatedAt: '2026-08-02T10:00:00.000Z',
    snapshotHash: 'abc123def4567890',
  };

  const section = buildPlanningContextSection('tasks/dev/manual-000072', projection);

  assert.match(section, /^## Related planning context$/m);
  assert.match(section, /Snapshot hash: abc123def4567890/);
  assert.match(section, /tasks\/dev\/manual-000072\/inputs\/planning-context\.json/);
  assert.match(section, /Roadmap parent: ri_ctx — Roadmap delivery lineage \(stage promoted/);
  assert.match(section, /WorkGraph: wg_delivery node node_target/);
  assert.match(section, /Roadmap delivery: partial \(1\/2 backlog items delivered/);

  const upstream = section.split('### Upstream')[1].split('###')[0];
  assert.match(upstream, /`depends-on` MANUAL-000010/);
  assert.match(upstream, /spec \.backlog\/specs\/manual-000010\.md/);
  assert.match(upstream, /· scheduler authority ·/);

  const downstream = section.split('### Downstream')[1].split('###')[0];
  assert.match(downstream, /`blocks` MANUAL-000013/);

  const siblings = section.split('### Siblings')[1];
  assert.match(siblings, /`promoted-sibling` MANUAL-000012/);
  assert.match(siblings, /context only \(no scheduler authority\)/);

  // Bounded: refs and spec paths only, never the related spec bodies.
  assert.equal(section.includes('## Acceptance Criteria'), false);
  assert.ok(section.length < 4000, 'related context must stay a bounded summary');
});

test('standalone backlog run renders an explicit empty planning-context state', () => {
  const projection: PlanningContextProjection = {
    backlogItemId: 'bk_standalone',
    relations: [],
    generatedAt: '2026-08-02T10:00:00.000Z',
    snapshotHash: 'deadbeefdeadbeef',
  };

  const section = buildPlanningContextSection('tasks/dev/manual-000073', projection);

  assert.match(section, /^## Related planning context$/m);
  assert.match(section, /Roadmap parent: none/);
  assert.match(section, /WorkGraph: not graph-linked/);
  assert.match(section, /None: this backlog item has no roadmap or WorkGraph relations\./);
  assert.equal(section.includes('### Upstream'), false);
});

test('run without a backlog item states why planning context is empty', () => {
  const section = buildPlanningContextSection('tasks/dev/manual-000074', null);
  assert.match(section, /No related planning context: this run is not linked to a backlog item\./);
});

test('the rendered brief is capped while the snapshot keeps everything', () => {
  const relations = Array.from({ length: 40 }, (_, index) => ({
    label: 'promoted-sibling' as const,
    direction: 'sibling' as const,
    targetKind: 'backlog' as const,
    targetId: `bk_${index}`,
    targetRef: `MANUAL-${String(index).padStart(6, '0')}`,
    source: 'roadmap-promotion' as const,
    schedulerAuthority: false,
    reason: 'Shares roadmap parent ri_x.',
  }));
  const projection: PlanningContextProjection = {
    backlogItemId: 'bk_target',
    relations,
    generatedAt: '2026-08-02T10:00:00.000Z',
    snapshotHash: 'cafebabecafebabe',
  };

  const section = buildPlanningContextSection('tasks/dev/x', projection);
  const rendered = section.match(/`promoted-sibling`/g) ?? [];
  assert.equal(rendered.length, PLANNING_CONTEXT_MAX_RELATIONS, 'brief stays bounded');
  assert.match(section, /16 of 40 relations omitted here/);
  assert.match(section, /snapshot artifact above holds all 40/);
});

for (const policy of ['normal-slot', undefined] as const) {
  test(`farm no-lookup context is ${policy ? 'present for a normal-slot trial' : 'absent for an ordinary run'}`, async (t) => {
    const run = makeRun(`EVAL-LOOKUP-${policy ?? 'ordinary'}`, `lookup-${policy ?? 'ordinary'}`);
    run.project = legacyProject;
    if (policy) {
      run.engineState = makeArtifactOnlyReplayRun().engineState;
      run.engineState!.evalExperiment!.blind = {
        version: 1,
        executionPolicy: policy,
        baseSha: 'a'.repeat(40),
        problemDigest: 'problem',
        referenceCommits: [],
        referencePatchId: 'reference',
        forbiddenInputs: [],
      };
    }
    let taskPath = '';
    t.after(async () => {
      if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
    });
    taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
    const task = await readFile(taskPath, 'utf8');
    assert.equal(task.includes('Do not look up the original answer:'), !!policy);
    assert.equal(task.includes('## Blind eval isolation'), !!policy);
    assert.doesNotMatch(task, /executionPolicy|referencePatchId|experimentManifestPath/);
  });
}

// The fixture slot `demo-ff-1` lives on machine `farmslot-demo` (pool/farmslot-demo.json).
// A task write consults the connected-node registry for that machine's agent-runtime
// release, so these tests declare one.
const fixtureSocket = { readyState: 1, send() {} } as unknown as import('ws').WebSocket;
function registerFixtureNode(runtimeVersion: string): void {
  registerNode(
    'farmslot-demo',
    1,
    fixtureSocket,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { node: { runtimeVersion } },
  );
}

test('an operator note is one section, ahead of the Task block it overrides', async (t) => {
  // The gateway only sends `operatorNote` to a node whose agent-runtime renders it;
  // below that release it keeps the old end-of-document section, so the fixture has
  // to declare a current node or it would exercise the fallback instead.
  registerFixtureNode('0.51.0');
  t.after(() => unregisterByWs(fixtureSocket));
  const note =
    'This is an evaluation. Work only in this checkout. Do not search other checkouts, branches, PRs, git history beyond the base, or the web for an existing fix.';
  const run = makeRun('EVAL-NOTE', 'task-note');
  run.project = legacyProject;
  run.taskNote = note;
  let taskPath = '';
  t.after(async () => {
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
  });
  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
  const task = await readFile(taskPath, 'utf8');
  assert.equal(task.match(/^## Operator note$/gm)?.length, 1);
  assert.match(
    task,
    new RegExp(`## Operator note\\n[\\s\\S]*${note.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  );
  // Run 1b7b8662 put this section on line 945 of 947 and the worker never read it.
  assert.ok(
    task.indexOf('## Operator note') < task.indexOf('## Task'),
    'the note precedes the Task block',
  );
  // The note is also a step, in front of the template's `mark complete --mark-last`
  // row so that --mark-last cannot tick it on the worker's behalf.
  const checklistPath = path.join(path.dirname(taskPath), 'CHECKLIST.md');
  assert.ok(existsSync(checklistPath), 'the run has an execution checklist');
  const items = enumerateChecklistCheckboxes(await readFile(checklistPath, 'utf8'));
  assert.match(items[items.length - 2].rawLabel, /Carry out the operator note/);
  assert.doesNotMatch(items[items.length - 1].rawLabel, /Carry out the operator note/);
  for (const item of items) {
    const printed = item.rawLabel.match(/^(?:\*\*)?(\d+)\./);
    if (printed) assert.equal(Number(printed[1]), item.stepNumber, item.rawLabel);
  }

  const plain = makeRun('EVAL-NOTE-ABSENT', 'task-note-absent');
  plain.project = legacyProject;
  const plainPath = await writeTaskFixture(plain, { skipCollisionCheck: true });
  t.after(async () => {
    await rm(path.dirname(plainPath), { recursive: true, force: true });
  });
  assert.doesNotMatch(await readFile(plainPath, 'utf8'), /^## Operator note$/m);
});

test('a node older than the renderer keeps the note, as the end-of-document section', async (t) => {
  // Dropping the note entirely on an un-redeployed node would be worse than the bug
  // this fixes, so the gateway degrades to the old placement instead.
  registerFixtureNode('0.50.6');
  t.after(() => unregisterByWs(fixtureSocket));
  const note = 'Repin the preview before anything else.';
  const run = makeRun('EVAL-NOTE-OLD-NODE', 'task-note-old-node');
  run.project = legacyProject;
  run.taskNote = note;
  const taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
  t.after(async () => {
    await rm(path.dirname(taskPath), { recursive: true, force: true });
  });
  const task = await readFile(taskPath, 'utf8');
  assert.doesNotMatch(task, /^## Operator note$/m);
  assert.match(task, /^## Note$/m);
  assert.ok(task.includes(note), 'the note still reaches the worker');
  const checklist = path.join(path.dirname(taskPath), 'CHECKLIST.md');
  assert.doesNotMatch(
    await readFile(checklist, 'utf8'),
    /Carry out the operator note/,
    'no step the old renderer never explained',
  );
});

// ─── Linked tickets in the task document ───
// The writer built LINKED_TICKETS from ticketData.linkedTickets alone, which only
// the PR-data path fills, so dev and fix-bug runs got no section at all. Operator
// additions live on run.linkedTicketRefs and reached no task document on any flow.
// runLinkedTicketsView already merges and resolves both; these pin that behaviour
// through the rendered document.
async function linkedTicketsSection(
  t: import('node:test').TestContext,
  variant: string,
  apply: (run: Run) => void,
  jiraBaseUrl: string | null = 'https://jira.example.test',
): Promise<string> {
  const { invalidateProjectVarsCache } = await import('@farmslot/slot-config');
  const configFile = path.join(legacyPack, 'project.json');
  const originalConfig = await readFile(configFile, 'utf8');
  const config = JSON.parse(originalConfig);
  if (jiraBaseUrl) config.jira = { base_url: jiraBaseUrl };
  else delete config.jira;
  await writeFile(configFile, JSON.stringify(config));
  invalidateProjectVarsCache(legacyProject);
  let taskPath = '';
  t.after(async () => {
    await writeFile(configFile, originalConfig);
    invalidateProjectVarsCache(legacyProject);
    if (taskPath) await rm(path.dirname(taskPath), { recursive: true, force: true });
  });
  const run = makeRun('PROJ-100', variant);
  run.project = legacyProject;
  run.flowType = 'fix-bug';
  apply(run);
  taskPath = await writeTaskFixture(run, { skipCollisionCheck: true });
  const task = await readFile(taskPath, 'utf8');
  const section = task.split('## Linked Tickets')[1];
  return section === undefined ? '' : section.split(/\n## /)[0];
}

test('an operator-added key reaches the task document beside the run ticket', async (t) => {
  const section = await linkedTicketsSection(t, 'linked-operator', (run) => {
    run.ticketOrPr = 'TAT-4752';
    run.ticketData = { ...run.ticketData!, source: 'jira', jiraKey: 'TAT-4752' };
    run.linkedTicketRefs = ['TAT-4740'];
  });
  assert.match(section, /\[TAT-4752\]\(https:\/\/jira\.example\.test\/browse\/TAT-4752\)/);
  assert.match(section, /\[TAT-4740\]\(https:\/\/jira\.example\.test\/browse\/TAT-4740\)/);
});

test('a Jira fix-bug run lists its own ticket as a link, with no placeholder', async (t) => {
  const section = await linkedTicketsSection(t, 'linked-single', (run) => {
    run.ticketOrPr = 'TAT-4752';
    run.ticketData = { ...run.ticketData!, source: 'jira', jiraKey: 'TAT-4752' };
  });
  assert.match(section, /\[TAT-4752\]\(https:\/\/jira\.example\.test\/browse\/TAT-4752\)/);
  assert.doesNotMatch(section, /_No linked tickets_/);
});

test('recorded linked tickets keep their own url and title', async (t) => {
  const section = await linkedTicketsSection(t, 'linked-recorded', (run) => {
    run.ticketOrPr = 'owner/repo#7';
    run.ticketData = {
      ...run.ticketData!,
      source: 'both',
      jiraKey: 'TAT-4752',
      linkedTickets: [
        {
          ref: 'TAT-4752',
          url: 'https://recorded.example.test/browse/TAT-4752',
          title: 'Recorded title',
          description: '',
          source: 'jira',
        },
      ],
    };
  });
  assert.match(
    section,
    /\[TAT-4752\]\(https:\/\/recorded\.example\.test\/browse\/TAT-4752\) — Recorded title/,
  );
  // The GitHub source ref must not acquire a Jira-shaped URL.
  assert.doesNotMatch(section, /jira\.example\.test\/browse\/owner/);
});

test('with no project jira base url a key stays unlinked rather than inventing a host', async (t) => {
  const section = await linkedTicketsSection(
    t,
    'linked-no-base',
    (run) => {
      run.ticketOrPr = 'TAT-4752';
      run.ticketData = { ...run.ticketData!, source: 'jira', jiraKey: 'TAT-4752' };
      run.linkedTicketRefs = ['TAT-4740'];
    },
    null,
  );
  assert.match(section, /TAT-4740/);
  assert.doesNotMatch(section, /\[TAT-4740\]\(/);
  assert.doesNotMatch(section, /https?:\/\//);
});

test('a manual backlog ref is not published as a Jira link', async (t) => {
  // MANUAL-000124 matches the Jira key shape, so resolving identities from
  // ticketOrPr alone would hand the worker a dead browse URL on any project with
  // a Jira base, while TICKET_URL stays empty for the same run.
  const section = await linkedTicketsSection(t, 'linked-manual', (run) => {
    run.ticketOrPr = 'MANUAL-000124';
    run.ticketData = { ...run.ticketData!, source: 'manual' };
  });
  assert.equal(section, '');
});

test('a key named by every source renders exactly once', async (t) => {
  // assert.match would pass a rendering that repeated the key, so this one pins
  // the whole section.
  const section = await linkedTicketsSection(t, 'linked-dedupe', (run) => {
    run.ticketOrPr = 'TAT-4752';
    run.linkedTicketRefs = ['TAT-4752'];
    run.ticketData = {
      ...run.ticketData!,
      source: 'jira',
      jiraKey: 'TAT-4752',
      linkedTickets: [
        {
          ref: 'TAT-4752',
          url: 'https://jira.example.test/browse/TAT-4752',
          title: 'Only once',
          description: '',
          source: 'jira',
        },
      ],
    };
  });
  assert.equal(
    section.trim(),
    '- [TAT-4752](https://jira.example.test/browse/TAT-4752) — Only once',
  );
});

test('a review-pr run renders exactly the recorded bullets', async (t) => {
  // The PR-bound flows are the behaviour that must not move, so assert the whole
  // section on the flow that actually populates linkedTickets, with one entry
  // whose title is empty.
  const section = await linkedTicketsSection(t, 'linked-review-pr', (run) => {
    run.flowType = 'review-pr';
    run.ticketOrPr = 'owner/repo#7';
    run.ticketData = {
      ...run.ticketData!,
      source: 'both',
      jiraKey: 'TAT-4752',
      linkedTickets: [
        {
          ref: 'TAT-4752',
          url: 'https://recorded.example.test/browse/TAT-4752',
          title: 'Recorded title',
          description: '',
          source: 'jira',
        },
        {
          ref: 'TAT-4740',
          url: 'https://recorded.example.test/browse/TAT-4740',
          title: '',
          description: '',
          source: 'jira',
        },
      ],
    };
    // An operator addition on a PR flow: the CHANGELOG claims PR runs are
    // covered, so pin it here rather than only on fix-bug.
    run.linkedTicketRefs = ['TAT-4700'];
  });
  assert.equal(
    section.trim(),
    [
      '- [TAT-4752](https://recorded.example.test/browse/TAT-4752) — Recorded title',
      '- [TAT-4740](https://recorded.example.test/browse/TAT-4740)',
      '- [TAT-4700](https://recorded.example.test/browse/TAT-4700)',
    ].join('\n'),
  );
});

test('the run Jira link supplies the browse root on a dev run, ahead of the project base', async (t) => {
  // refreshRunLinks stores the run's Jira link before the task is written, so a
  // real dev run resolves through that link and the project base is only the
  // fallback after it. Every other case here runs with no links at all.
  const section = await linkedTicketsSection(t, 'linked-run-link', (run) => {
    run.flowType = 'dev';
    run.ticketOrPr = 'TAT-4752';
    run.ticketData = { ...run.ticketData!, source: 'jira', jiraKey: 'TAT-4752' };
    run.linkedTicketRefs = ['TAT-4740'];
    run.links = [{ label: 'Jira', url: 'https://runlink.example.test/browse/TAT-4752' }];
  });
  assert.equal(
    section.trim(),
    [
      '- [TAT-4752](https://runlink.example.test/browse/TAT-4752)',
      '- [TAT-4740](https://runlink.example.test/browse/TAT-4740)',
    ].join('\n'),
  );
});

test('a base url with a trailing slash does not double it', async (t) => {
  const section = await linkedTicketsSection(
    t,
    'linked-trailing-slash',
    (run) => {
      run.ticketOrPr = 'TAT-4752';
      run.ticketData = { ...run.ticketData!, source: 'jira', jiraKey: 'TAT-4752' };
    },
    'https://jira.example.test/',
  );
  assert.match(section, /\(https:\/\/jira\.example\.test\/browse\/TAT-4752\)/);
  assert.doesNotMatch(section, /\/\/browse/);
});

test('a failed first fetch does not reorder a review-pr run bullets', async (t) => {
  // jiraKey is the first key whose fetch succeeded, and runLinkedTicketRefs leads
  // with it, so without the document builder's ordering a run whose first linked
  // key 404'd would publish its bullets in a different order than before.
  const section = await linkedTicketsSection(t, 'linked-order', (run) => {
    run.flowType = 'review-pr';
    run.ticketOrPr = 'owner/repo#7';
    run.ticketData = {
      ...run.ticketData!,
      source: 'both',
      jiraKey: 'TAT-4752',
      linkedTickets: [
        {
          ref: 'TAT-4740',
          url: 'https://recorded.example.test/browse/TAT-4740',
          title: '',
          description: '',
          source: 'jira',
        },
        {
          ref: 'TAT-4752',
          url: 'https://recorded.example.test/browse/TAT-4752',
          title: 'Fetched second',
          description: '',
          source: 'jira',
        },
      ],
    };
  });
  assert.equal(
    section.trim(),
    [
      '- [TAT-4740](https://recorded.example.test/browse/TAT-4740)',
      '- [TAT-4752](https://recorded.example.test/browse/TAT-4752) — Fetched second',
    ].join('\n'),
  );
});
