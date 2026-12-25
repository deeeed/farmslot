import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { isMainModule } from './lib/step-timing.mjs';
import { verifyBuildReceipt } from './ci-build-state.mjs';
import {
  commandKey,
  monolithicCommands,
  quoteCommand,
  taskId,
  testFiles,
} from './full-ci-commands.mjs';
import { assertCoverage, inDocsPipeline, wordsOf, wrapper } from './full-ci-coverage.mjs';
import { balance } from './pr-ci-plan.mjs';
export { assertCoverage } from './full-ci-coverage.mjs';

const pipelineDurations = JSON.parse(
  readFileSync(new URL('./full-ci-pipeline-durations.json', import.meta.url), 'utf8'),
).pipelines;

export function pipelineKey(task) {
  if (task.workspace) return `workspace:${task.workspace}`;
  return inDocsPipeline(task) ? 'generated docs' : (task.label ?? task.command);
}

function taskSeconds(task) {
  if (task.label === 'companion tests') return 72;
  if (task.label === 'recipe operational gates') return 106;
  if (task.label?.includes('panel') || task.label === 'offline-first reads') return 130;
  if (
    task.command.includes('check-farmslot-package-readiness.mjs') &&
    task.command.includes('--pack')
  )
    return 120;
  if (task.command.includes('run-tsx-tests.mjs') && task.cwd === 'apps/command-center') return 140;
  if (task.command.includes('check-recipe-operational')) return 110;
  if (task.command.includes('tsc')) return 25;
  return 12;
}

function pipelineSeconds(tasks, measuredPipelines) {
  return (
    measuredPipelines[pipelineKey(tasks[0])] / 1000 ||
    tasks.reduce((sum, task) => sum + taskSeconds(task), 0)
  );
}

/** GitHub starts matrix jobs in order, so the longest must not wait for a free slot. */
export function fullCiMatrix(plan) {
  return [...plan.jobs]
    .sort((a, b) => b.seconds - a.seconds || a.id.localeCompare(b.id))
    .map(({ id, lint, node24 }) => ({ id, lint: Boolean(lint), node24: Boolean(node24) }));
}

export function createFullPlan(root, durations = {}, measuredPipelines = pipelineDurations) {
  const baseline = monolithicCommands(root);
  const unique = [...new Map(baseline.map((task) => [commandKey(task), task])).values()];
  const desktop = unique.filter((task) => task.platform === 'darwin');
  const node24 = unique.filter((task) => task.node === 24);
  const commands = unique.filter(
    (task) => task.platform === 'linux' && task.node === 22 && !task.buildOwner,
  );
  const wrappers = commands.map((task) => ({ task, runner: wrapper(task, root) }));
  const gateway = wrappers.find(
    ({ task, runner }) =>
      runner && task.workspace === '@farmslot/gateway' && runner.parsed.roots.includes('src'),
  );
  if (!gateway) throw new Error('Missing full gateway test command');
  const gatewayFiles = testFiles(gateway.task, root);
  const coveredGateway = new Set(
    gatewayFiles.map((file) => JSON.stringify([file, gateway.runner.profile])),
  );
  const fileMs = (file) => durations[file] ?? 1500;
  const jobs = balance(gatewayFiles, 8, fileMs).map((files, index) => {
    const cwd = path.relative(root, gateway.runner.cwd).split(path.sep).join('/');
    const args = [
      'node',
      'scripts/quality/run-tsx-tests.mjs',
      '--cwd',
      cwd,
      '--tsconfig',
      gateway.runner.parsed.tsconfig ?? 'tsconfig.json',
      '--workers',
      String(gateway.runner.parsed.workers ?? 4),
      ...(gateway.runner.parsed.nodeTest ? ['--node-test'] : []),
      ...files.map((file) => path.posix.relative(cwd, file)),
    ];
    return {
      id: `gateway-${index + 1}`,
      seconds: files.reduce((sum, file) => sum + fileMs(file), 0) / 1000,
      tasks: [{ ...gateway.task, cwd: '.', command: quoteCommand(args), words: args }],
    };
  });
  const remaining = commands
    .filter((task) => {
      const runner = wrapper(task, root);
      return (
        !runner ||
        !testFiles(task, root).every((file) =>
          coveredGateway.has(JSON.stringify([file, runner.profile])),
        )
      );
    })
    .map((task) =>
      task.command.includes('scripts/quality/check-farmslot-package-readiness.mjs') &&
      task.command.includes('--pack')
        ? { ...task, command: `${task.command} --prebuilt` }
        : task,
    );
  const pipelines = new Map();
  for (const task of remaining) {
    const key = pipelineKey(task);
    const pipeline = pipelines.get(key) ?? [];
    pipeline.push(task);
    pipelines.set(key, pipeline);
  }
  // Package and generated-doc pipelines retain their command order and checkout.
  // Share the seven existing buckets so slow guards cannot form a second tail.
  const seconds = (tasks) => pipelineSeconds(tasks, measuredPipelines);
  for (const [index, groups] of balance([...pipelines.values()], 7, seconds).entries()) {
    const tasks = groups.flat();
    jobs.push({
      id: `pipeline-${index + 1}`,
      seconds: groups.reduce((sum, tasks) => sum + seconds(tasks), 0),
      lint: tasks.some((task) => task.command.includes('check-eslint-ratchet')),
      tasks,
    });
  }
  const withIds = (tasks) =>
    tasks.map((task) => {
      const runner = wrapper(task, root);
      return {
        ...task,
        id: taskId(task),
        words: wordsOf(task),
        ...(runner
          ? {
              reportCwd: path.relative(root, runner.cwd).split(path.sep).join('/') || '.',
              tests: testFiles(task, root).sort(),
            }
          : {}),
      };
    });
  const plan = {
    version: 1,
    mode: 'full',
    prerequisites: true,
    jobs: jobs.map((job) => ({ ...job, tasks: withIds(job.tasks) })),
    desktop: { id: 'desktop', tasks: withIds(desktop) },
  };
  const compatibilityOwner = plan.jobs.find((job) => job.id === 'pipeline-7');
  compatibilityOwner.tasks.push(...withIds(node24));
  compatibilityOwner.node24 = true;
  compatibilityOwner.seconds += node24.reduce((sum, task) => sum + taskSeconds(task), 0);
  plan.coverage = assertCoverage(plan, root);
  return plan;
}

if (isMainModule(import.meta.url)) {
  const root = process.cwd();
  verifyBuildReceipt(root);
  const durations = JSON.parse(readFileSync('scripts/quality/ci-test-durations.json', 'utf8'));
  const plan = createFullPlan(root, durations);
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (sha.status !== 0) throw new Error(sha.stderr);
  plan.sha = sha.stdout.trim();
  mkdirSync('.cache/full-ci', { recursive: true });
  writeFileSync('.cache/full-ci/plan.json', `${JSON.stringify(plan, null, 2)}\n`);
  writeFileSync('.cache/full-ci/coverage.json', `${JSON.stringify(plan.coverage, null, 2)}\n`);
  if (process.env.FULL_CI_BASELINE_REF) {
    const { compareParentCoverage } = await import('./full-ci-parent-coverage.mjs');
    const comparison = compareParentCoverage(
      root,
      process.env.FULL_CI_BASELINE_REF,
      plan.coverage.matrix,
    );
    writeFileSync(
      '.cache/full-ci/coverage-parent.json',
      `${JSON.stringify(comparison, null, 2)}\n`,
    );
  }
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `matrix=${JSON.stringify({ include: fullCiMatrix(plan) })}\n`,
    );
  console.log(
    JSON.stringify({
      jobs: plan.jobs.length,
      files: plan.coverage.baseline.files.length,
      guards: plan.coverage.baseline.guards.length,
      diff: plan.coverage.diff,
    }),
  );
}
