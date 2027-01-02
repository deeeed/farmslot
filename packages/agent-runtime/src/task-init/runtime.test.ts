import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildBranchUpdateGuardCommand,
  buildBranchUpdateInstructions,
  buildHandoffMetadata,
  buildTaskDocument,
  builtinTerminalContract,
  defaultMarkCommand,
  ensureTaskRuntime,
  refreshTaskAcceptanceInputs,
} from './index.js';
import { installedTaskCommands } from './runtime-command.js';

test('a producer-built handoff without criteria can gain criteria on refresh', () => {
  const handoff = buildHandoffMetadata({
    attemptId: 'empty-criteria',
    surface: 'farmslot',
    project: 'example',
    flow: 'dev',
    title: 'Initially no criteria',
    sourceKind: 'jira',
    acceptanceCriteria: [],
    terminalContract: builtinTerminalContract('dev'),
  });
  assert.equal(Object.hasOwn(handoff.task, 'acceptanceCriteria'), false);
  const taskMarkdown = buildTaskDocument({
    flowType: 'dev',
    modePreamble: '',
    vars: { TASK_DIR: '.task/empty-criteria' },
    description: 'Initially no criteria',
    acceptanceCriteria: [],
    hasTicketData: true,
  });
  const input = {
    handoff: JSON.stringify(handoff),
    taskMarkdown,
    runId: handoff.attemptId,
    project: handoff.project,
    flow: handoff.flow,
    previousCriteria: [],
    criteria: ['The new behavior is proven.'],
  };
  const refreshed = refreshTaskAcceptanceInputs(input);
  assert.deepEqual(JSON.parse(refreshed.handoff).task.acceptanceCriteria, input.criteria);
  assert.match(refreshed.taskMarkdown, /- The new behavior is proven\./);
  assert.deepEqual(refreshTaskAcceptanceInputs({ ...input, ...refreshed }), refreshed);
  for (const acceptanceCriteria of [null, 'invalid', [42]])
    assert.throws(
      () =>
        refreshTaskAcceptanceInputs({
          ...input,
          handoff: JSON.stringify({ ...handoff, task: { ...handoff.task, acceptanceCriteria } }),
        }),
      /handoff identity is invalid/,
    );
});

test('interactive task documents teach the shared operator wait and resume commands', () => {
  const input = {
    flowType: 'dev',
    modePreamble: '',
    vars: { TASK_DIR: '.task/operator', MODE: 'interactive' },
    description: 'Review the approach before continuing',
    acceptanceCriteria: [],
    hasTicketData: false,
  };
  const interactive = buildTaskDocument(input);
  assert.match(interactive, /\.task\/operator\/mark wait --who .* --reason/);
  assert.match(interactive, /\.task\/operator\/mark resume/);
  assert.match(interactive, /Resuming grants no approval or completion/);
  assert.doesNotMatch(
    buildTaskDocument({ ...input, vars: { ...input.vars, MODE: 'autonomous' } }),
    /## Waiting for an operator/,
  );
});

test('a static reviewer can use its engine completion command without generic development guidance', () => {
  const input = {
    flowType: 'review-pr',
    modePreamble: '',
    vars: { TASK_DIR: '.task/review' },
    description: 'Inspect a frozen change',
    acceptanceCriteria: [],
    hasTicketData: false,
  };
  const command =
    'Finish with `.task/review/mark complete --mark-last`. Never hand-write `SIGNAL.json`.';
  const document = buildTaskDocument({ ...input, completionInstructions: command });
  assert(document.includes(command));
  assert.equal((document.match(/mark complete --mark-last/g) ?? []).length, 1);
  assert.doesNotMatch(document, /mark no-change|Recipe ACs/);
  assert.equal((document.match(/^## Diff scope$/gm) ?? []).length, 1);
  assert.match(buildTaskDocument(input), /mark no-change/);
});

test('task instructions consume supplied helper commands and leave verdicts to recipe execution', () => {
  const input = {
    flowType: 'dev',
    modePreamble: '',
    vars: {
      TASK_DIR: '.task/proof',
      farmslot_dir: '/wrong/deployment',
      AC_CMD: 'node /connected/runtime/acceptance-cli.cjs',
      ARTIFACT_CHECK_CMD: 'node /connected/runtime/check-task-artifact-contract.mjs',
    },
    description: 'Prove the task',
    acceptanceCriteria: ['The task behavior passes'],
    hasTicketData: true,
  };
  const document = buildTaskDocument(input);
  assert.match(
    document,
    /node \/connected\/runtime\/acceptance-cli\.cjs list --task-dir "\.task\/proof"/,
  );
  assert.match(
    document,
    /node \/connected\/runtime\/check-task-artifact-contract\.mjs "\.task\/proof"/,
  );
  assert.match(document, /proofTargets/);
  assert.match(document, /Prefix every task proof invocation.*RECIPE_TASK_DIR=.*cd.*\.task\/proof/);
  assert.match(document, /proves/);
  assert.match(
    document,
    /--contract "\.task\/proof\/inputs\/worker-terminal-contract\.json" --terminal complete/,
  );
  assert.match(document, /fresh directory under.*artifacts\/recipe-runs/);
  assert.match(document, /run gate.*authorized person.*untestable override.*reason/);
  assert.doesNotMatch(document, /\/wrong\/deployment|ac set .*proven/);
  const standalone = buildTaskDocument({ ...input, vars: { TASK_DIR: '.task/proof' } });
  assert.ok(
    standalone.includes(
      defaultMarkCommand().replace('scripts/mark-checklist-step.cjs', 'bin/farmslot-agent.mjs') +
        ' ac',
    ),
  );
  assert.ok(
    standalone.includes(
      defaultMarkCommand().replace('scripts/mark-checklist-step.cjs', 'bin/farmslot-agent.mjs') +
        ' artifact-check',
    ),
  );
});

test('branch maintenance consumes the supplied publication base separately from freshness', () => {
  for (const flowType of ['pr-complete', 'update-branch', 'ci-fix']) {
    const document = buildTaskDocument({
      flowType,
      modePreamble: '',
      vars: {
        TASK_DIR: '.task/stack',
        BRANCH: 'feat/child',
        PUBLICATION_BASE: 'feat/upstream',
        DEFAULT_BRANCH: 'trunk',
      },
      description: 'Maintain child work',
      acceptanceCriteria: [],
      hasTicketData: true,
    });
    assert.match(document, /PUBLICATION_BASE: feat\/upstream/);
    assert.match(document, /Branch updates target `origin\/feat\/upstream`/);
    assert.match(document, /default-branch freshness checks separate/);
    assert.ok(document.includes(buildBranchUpdateInstructions('feat/upstream')));
    assert.doesNotMatch(document, /rebase onto `origin\/trunk`/);
  }
});

test('existing tasks receive the shared runtime without replacing author data', async (t) => {
  const taskDir = await mkdtemp(path.join(tmpdir(), 'existing-task-runtime-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  await writeFile(path.join(taskDir, 'TASK.md'), '# Manual task\n- [ ] Prove behavior\n');
  await writeFile(path.join(taskDir, 'CHECKLIST.md'), '# Author checklist\n- [x] Prior work\n');
  const terminalContract = builtinTerminalContract('dev');
  const handoff = buildHandoffMetadata({
    attemptId: 'fixture',
    surface: 'farmslot',
    project: 'example',
    flow: 'dev',
    title: 'Manual task',
    sourceKind: 'text',
    acceptanceCriteria: [],
    terminalContract,
  });
  await ensureTaskRuntime({
    taskDir,
    markCommand: 'node fixture-marker',
    handoff,
    terminalContract,
    checklistMarkdown: '- [ ] New default\n',
  });
  assert.equal(
    await readFile(path.join(taskDir, 'TASK.md'), 'utf8'),
    '# Manual task\n- [ ] Prove behavior\n',
  );
  assert.equal(
    await readFile(path.join(taskDir, 'CHECKLIST.md'), 'utf8'),
    '# Author checklist\n- [x] Prior work\n',
  );
  assert.ok((await stat(path.join(taskDir, 'mark'))).mode & 0o100);
  assert.match(await readFile(path.join(taskDir, 'mark'), 'utf8'), /node fixture-marker/);
  const saved = await readFile(path.join(taskDir, 'inputs/handoff.json'), 'utf8');
  await ensureTaskRuntime({
    taskDir,
    handoff: { ...handoff, attemptId: 'replacement' },
    terminalContract,
    checklistMarkdown: null,
  });
  assert.equal(await readFile(path.join(taskDir, 'inputs/handoff.json'), 'utf8'), saved);
  await ensureTaskRuntime({
    taskDir,
    handoff,
    terminalContract: { ...terminalContract, resolvedAt: new Date().toISOString() },
    markCommand: 'node updated-marker',
    checklistMarkdown: null,
  });
  assert.match(await readFile(path.join(taskDir, 'mark'), 'utf8'), /node updated-marker/);
  for (const changed of [
    { ...handoff, flow: 'fix-bug' },
    { ...handoff, task: { ...handoff.task, acceptanceCriteria: ['Prove the new gate'] } },
  ]) {
    await assert.rejects(
      ensureTaskRuntime({ taskDir, handoff: changed, terminalContract, checklistMarkdown: null }),
      /Existing task handoff differs/,
    );
  }
  await assert.rejects(
    ensureTaskRuntime({
      taskDir,
      handoff,
      terminalContract: builtinTerminalContract('fix-bug'),
      checklistMarkdown: null,
    }),
    /Existing worker terminal contract differs/,
  );
  assert.equal(await readFile(path.join(taskDir, 'inputs/handoff.json'), 'utf8'), saved);
  assert.equal(
    await readFile(path.join(taskDir, 'CHECKLIST.md'), 'utf8'),
    '# Author checklist\n- [x] Prior work\n',
  );
});

test('maintenance commands reuse one captured operation and refuse missing stack ownership', () => {
  const vars = {
    PUBLICATION_BASE: 'parent',
    DEFAULT_BRANCH: 'main',
    REPO: '/product',
    BRANCH: 'child',
    BRANCH_UPDATE_SCRIPT: '/supplying/runtime/branch-update.mjs',
    BRANCH_UPDATE_CONTEXT: JSON.stringify({ id: 'retained-operation', kind: 'rebase' }),
  };
  assert.equal(
    buildBranchUpdateGuardCommand(vars),
    `node '/supplying/runtime/branch-update.mjs' execute '${vars.BRANCH_UPDATE_CONTEXT}'`,
  );
  assert.equal(
    buildBranchUpdateGuardCommand(vars, 'push'),
    `node '/supplying/runtime/branch-update.mjs' push '${vars.BRANCH_UPDATE_CONTEXT}'`,
  );
  assert.match(
    buildBranchUpdateGuardCommand({ ...vars, BRANCH_UPDATE_CONTEXT: '' }),
    /PARENT_BOUNDARY_MISSING/,
  );
  const ordinary = buildBranchUpdateGuardCommand({
    ...vars,
    BRANCH_UPDATE_CONTEXT: '',
    PUBLICATION_BASE: 'main',
  });
  assert.match(ordinary, /execute.*ordinary/);
  assert.ok(ordinary.includes('"baseRef":"main"'));
});

// The task document supplies the same policy regardless of pack or selected review depth.
test('all worker review paths receive the shared scope rule exactly once', () => {
  for (const flowType of ['dev', 'fix-bug', 'self-review', 'review', 'review-pr']) {
    const document = buildTaskDocument({
      flowType,
      modePreamble: '',
      vars: { TASK_DIR: '.task/review' },
      description: 'Review the ticket',
      acceptanceCriteria: ['The requested behavior works'],
      hasTicketData: true,
    });
    assert.equal(document.split('\n## Diff scope\n').length - 1, 1);
    assert.ok(
      document.includes('Each file must serve an acceptance criterion or a test it requires'),
    );
    assert.ok(document.includes('Any scope BLOCKER requires REQUEST_CHANGES, never APPROVE'));
  }
});

test('CI fix push commands carry scope for ordinary and pinned branch maintenance', () => {
  const scope = JSON.stringify({
    baseRef: 'main',
    headSha: 'a'.repeat(40),
    ownedFiles: ['src/product.ts'],
  });
  const vars = {
    REPO: '/product',
    BRANCH: 'fix/product',
    PUBLICATION_BASE: 'main',
    DEFAULT_BRANCH: 'main',
    BRANCH_UPDATE_SCRIPT: '/runtime/branch-update.mjs',
    CI_FIX_SCOPE: scope,
  };
  assert.equal(
    buildBranchUpdateGuardCommand(vars, 'push'),
    `node '/runtime/branch-update.mjs' push '${JSON.stringify({ kind: 'ordinary', repo: '/product', branch: 'fix/product', baseRef: 'main' })}' '${scope}'`,
  );
  assert.equal(
    buildBranchUpdateGuardCommand({ ...vars, BRANCH_UPDATE_CONTEXT: '{"id":"pinned"}' }, 'push'),
    `node '/runtime/branch-update.mjs' push '{"id":"pinned"}' '${scope}'`,
  );
  assert.equal(
    buildBranchUpdateGuardCommand(vars),
    `node '/runtime/branch-update.mjs' execute '${JSON.stringify({ kind: 'ordinary', repo: '/product', branch: 'fix/product', baseRef: 'main' })}'`,
  );
});

test('Farm-only shape guidance uses its supplied task helper and never changes standalone defaults', () => {
  const input = {
    flowType: 'dev',
    modePreamble: '',
    vars: { TASK_DIR: '.task/proof' },
    description: 'Read state',
    acceptanceCriteria: ['State is observed'],
    hasTicketData: true,
  };
  assert.doesNotMatch(buildTaskDocument(input), /recipe-quality feedback|advisory shape scores/);
  for (const flowType of ['review', 'review-pr', 'ci-fix', 'review-fix']) {
    assert.doesNotMatch(
      buildTaskDocument({
        ...input,
        flowType,
        vars: { ...input.vars, FARM_RECIPE_SHAPE_FEEDBACK: '1' },
      }),
      /recipe-quality feedback|advisory shape scores/,
    );
  }
  const document = buildTaskDocument({
    ...input,
    vars: {
      ...input.vars,
      FARM_RECIPE_SHAPE_FEEDBACK: '1',
      RECIPE_QUALITY_FEEDBACK_CMD:
        'node /retained/runtime/farmslot-agent.mjs recipe-quality feedback',
    },
  });
  assert.match(
    document,
    /node \/retained\/runtime\/farmslot-agent\.mjs recipe-quality feedback --task "\.task\/proof"/,
  );
  // Double quotes, so a path written with a variable still expands in the worker's shell.
  const retained = installedTaskCommands(() => '$FARMSLOT_HOME/task pins/farmslot-agent.mjs');
  const entry = 'node "$FARMSLOT_HOME/task pins/farmslot-agent.mjs"';
  assert.equal(retained.RECIPE_QUALITY_FEEDBACK_CMD, `${entry} recipe-quality feedback`);
  assert.equal(retained.AC_CMD, `${entry} ac`);
  assert.match(document, /Without that gate, completion still refuses/);
  assert.match(document, /leave a passing recipe as it is, whatever those scores say/);
  assert.match(document, /Rerun proof only for a registered worker AC it reports missing/);
  assert.doesNotMatch(document, /≥0\.|Improve and rerun|which target cannot be reached/);
});

test('TASK.md generation expands leading tilde paths so double-quoted zsh commands work directly', (t) => {
  const previousHome = process.env.HOME;
  const fakeHome = '/home/worker';
  process.env.HOME = fakeHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  const retained = installedTaskCommands(
    () =>
      '~/.farmslot-fleet-child/state/task-pins/abc/cli/packages/agent-runtime/bin/farmslot-agent.mjs',
  );
  const expectedBin =
    '/home/worker/.farmslot-fleet-child/state/task-pins/abc/cli/packages/agent-runtime/bin/farmslot-agent.mjs';
  assert.equal(retained.AC_CMD, `node "${expectedBin}" ac`);
  assert.equal(retained.ARTIFACT_CHECK_CMD, `node "${expectedBin}" artifact-check`);
  assert.equal(
    retained.RECIPE_QUALITY_FEEDBACK_CMD,
    `node "${expectedBin}" recipe-quality feedback`,
  );
  assert.equal(retained.BRANCH_UPDATE_SCRIPT, expectedBin);

  const document = buildTaskDocument({
    flowType: 'fix-bug',
    modePreamble: '',
    vars: {
      TASK_DIR: '~/.farmslot-fleet-child/tasks/ext-48457',
      REPO: '~/dev/product',
      FARM_RECIPE_SHAPE_FEEDBACK: '1',
      AC_CMD: 'node "~/.farmslot-fleet-child/bin/farmslot-agent.mjs" ac',
      ARTIFACT_CHECK_CMD: 'node "~/.farmslot-fleet-child/bin/farmslot-agent.mjs" artifact-check',
      RECIPE_QUALITY_FEEDBACK_CMD:
        'node "~/.farmslot-fleet-child/bin/farmslot-agent.mjs" recipe-quality feedback',
    },
    description: 'Verify zsh commands without tilde quoting errors.',
    acceptanceCriteria: ['AC-1: proof runs cleanly in zsh'],
    hasTicketData: true,
  });
  assert.doesNotMatch(document, /"~\/\.farmslot-fleet-child\//);
  assert.match(
    document,
    /node "\/home\/worker\/\.farmslot-fleet-child\/bin\/farmslot-agent\.mjs" ac list --task-dir "\/home\/worker\/\.farmslot-fleet-child\/tasks\/ext-48457"/,
  );
  assert.match(
    document,
    /node "\/home\/worker\/\.farmslot-fleet-child\/bin\/farmslot-agent\.mjs" artifact-check "\/home\/worker\/\.farmslot-fleet-child\/tasks\/ext-48457"/,
  );
  assert.match(document, /REPO: \/home\/worker\/dev\/product/);
});
