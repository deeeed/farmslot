// Isolated gateway + remote node: a run created with `skillsRef` consumes the gateway's snapshot
// on the node, a mutated node copy is refused, and the node-parity doctor section probes the node.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type GatewayDoctorResult,
  isTerminalRunStatus,
  type Run,
} from '../../../packages/protocol/src/index.js';
import { cleanupOnExit, poll, startReaper } from '../lib/isolated-stack.mjs';
import { type RemoteNodeStack, startRemoteNodeStack } from '../lib/remote-node-stack.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(
  process.argv[2] ?? path.join(root, 'temp/skills-override-remote', String(Date.now())),
);
await mkdir(evidence, { recursive: true });
const save = (name: string, value: unknown) =>
  writeFile(path.join(evidence, name), `${JSON.stringify(value, null, 2)}\n`);

const inputs = await mkdtemp('/tmp/skills-override-inputs-');
const skills = path.join(inputs, 'skills');
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: skills,
    encoding: 'utf8',
  }).trim();
const template = path.join(skills, 'templates/dev/core.md');
const writeLoop = (loop: string) =>
  writeFile(
    template,
    `---\nid: dev/core\nflow: dev\nplatforms: [cli]\n---\n# Skills ${loop}\n- [ ] Observe ${loop}.\n`,
  );
await mkdir(path.dirname(template), { recursive: true });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Canary');
git('config', 'user.email', 'canary@example.com');
await writeLoop('loop 1');
git('add', '.');
git('commit', '-qm', 'loop 1');
git('checkout', '-qb', 'loop-2');
await writeLoop('loop 2');
// Only the override has this template, so every selection before dispatch must read the override.
const templateId = 'dev/loop-2';
await writeFile(
  path.join(skills, `templates/${templateId}.md`),
  `---\nid: ${templateId}\nflow: dev\nplatforms: [cli]\n---\n# Skills loop 2\n- [ ] Observe.\n`,
);
git('add', '.');
git('commit', '-qm', 'loop 2');
const loop2Sha = git('rev-parse', 'HEAD');
git('checkout', '-q', 'main');

const project = 'skills-override-proof';
const slot = `${project}-1`;
const reaper = startReaper();
reaper.path(inputs);
let stack: RemoteNodeStack | undefined;
let stop: (() => Promise<string[]>) | undefined;
let run: Run | undefined;
const result: Record<string, unknown> = { loop2Sha, status: 'FAIL' };
const cleanup = cleanupOnExit(async () => {
  const errors: string[] = [];
  if (stack && run) {
    try {
      const latest = (await stack.call<{ run: Run }>('run.get', { runId: run.id })).run;
      if (!isTerminalRunStatus(latest.status))
        await stack.connection().call('run.cancel', { runId: run.id }, { timeoutMs: 180_000 });
    } catch (error) {
      errors.push(`run closeout: ${String(error)}`);
    }
  }
  // The stack's own cleanup cannot remove read-only snapshot directories.
  if (stack)
    execFileSync('find', [
      ...[stack.fixture, '-type', 'd', '-name', 'skills-overrides', '-prune'],
      ...['-exec', 'chmod', '-R', 'u+w', '{}', '+'],
    ]);
  errors.push(...((await stop?.()) ?? []));
  execFileSync('chmod', ['-R', 'u+w', inputs]);
  execFileSync('rm', ['-rf', inputs]);
  if (!errors.length) reaper.done();
  await save('RESULT.json', { ...result, cleanupErrors: errors });
  if (result.status !== 'PASS' || errors.length) process.exitCode = 1;
});

try {
  stack = await startRemoteNodeStack({
    root,
    evidence,
    machine: 'skills-proof-node',
    slots: [slot],
    gatewayEnv: { METAMASK_SKILLS_DIR: skills },
    nodeEnv: { METAMASK_SKILLS_DIR: path.join(inputs, 'absent-on-node') },
    cliSnapshots: path.resolve(
      process.env.FARMSLOT_SKILLS_PROOF_CLI_CACHE ?? path.join(evidence, 'cli-snapshots'),
    ),
    nodeBin: path.dirname(process.execPath),
    ownerTag: 'skills-override-remote',
    nodeLink: process.env.FARMSLOT_SKILLS_PROOF_NODE_LINK === '1',
    reaper,
    onCleanup: (callback) => {
      stop = callback;
    },
    log: async (event, detail) => {
      await appendFile(
        path.join(evidence, 'trace.jsonl'),
        `${JSON.stringify({ event, ...detail })}\n`,
      );
      console.log(event);
    },
    projects: (holds) => {
      const scripts = path.join(path.dirname(holds), 'scripts/lib');
      mkdirSync(scripts, { recursive: true });
      copyFileSync(
        path.join(root, 'scripts/lib/resolve-farmslot-cli.sh'),
        path.join(scripts, 'resolve-farmslot-cli.sh'),
      );
      return [
        {
          name: project,
          projectJson: {
            default_branch: 'main',
            default_safety_tier: 'dangerous',
            paths: { runtime_dir: '.agent', artifact_dir: '.task' },
            review: { enabled: false },
            execution_templates: {
              sources: [
                {
                  id: 'skills',
                  kind: 'workspace',
                  root: { env: 'METAMASK_SKILLS_DIR' },
                  subpath: 'templates',
                },
              ],
              defaults: [{ when: { flow: 'dev' }, templateId: 'dev/core' }],
            },
            qa: {
              default_profile: 'smoke',
              profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
            },
            scripted: {
              commands: {
                wait: { command: "node -e 'setInterval(() => {}, 1000)'", timeout_ms: 120_000 },
              },
            },
            hooks: {
              post_merge_install: 'printf %s "$METAMASK_SKILLS_DIR" > .agent/skills-dir',
            },
            prepare: {
              default: 'fixture',
              compatibility_profile: 'fixture',
              profiles: { fixture: { label: 'Git and deps', phases: ['git', 'deps'] } },
            },
          },
          files: {
            'templates/worker/dev.md': '# Dev\n- [ ] Observe\n',
            'templates/prompts/worker-dispatch.md': 'Read {{TASK_FILE}}.\n',
          },
        },
      ];
    },
    seeds: {
      [project]: {
        'README.md': 'Skills override proof.\n',
        '.gitignore': '.agent/\n.task/\ntasks/\ntemp/\n',
      },
    },
  });
  const { call } = stack;

  const doctor = await call<GatewayDoctorResult>('gateway.doctor', { sectionId: 'node-parity' });
  await save('PARITY.json', doctor);
  const parity = doctor.sections[0]!.checks;
  assert.deepEqual(
    parity.filter((check) => check.id.startsWith('probe:')),
    [],
    'the connected node answered the parity probe',
  );
  assert.ok(parity.some((check) => check.id === 'claude-auth'));

  run = (
    await call<{ run: Run }>('run.create', {
      project,
      // No slot: FIND_SLOT places the run on the remote node.
      executionTemplateId: templateId,
      flowType: 'dev',
      mode: 'autonomous',
      lane: 'validation',
      ticketOrPr: 'FIXTURE-1',
      runner: 'scripted',
      model: 'scripted',
      transport: 'tmux',
      scripted: { mode: 'command', commandRef: 'wait' },
      completionPolicy: 'artifact-only',
      safetyTier: 'dangerous',
      skillsRef: 'loop-2',
      ticketData: {
        source: 'manual',
        title: 'Skills override proof',
        description: 'Dispatch only.',
        affectedArea: '',
        acceptanceCriteria: ['The remote slot reads the overridden Skills ref'],
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
      },
    })
  ).run;
  run = await poll(
    'remote dispatch with a Skills override',
    async () => {
      const value = (await call<{ run: Run }>('run.get', { runId: run!.id })).run;
      await save('RUN.json', value);
      if (['blocked', 'failed', 'cancelled'].includes(value.status))
        throw new Error(value.error ?? value.status);
      return value.steps.find((step) => step.name === 'dispatch')?.status === 'done'
        ? value
        : undefined;
    },
    90_000,
  );
  assert.equal(run.skillsSourceOverride?.resolvedSha, loop2Sha);
  assert.ok(run.taskFile);

  const slotRepo = stack.slotRepo(slot);
  const nodeCheckout = await readFile(path.join(slotRepo, '.agent/skills-dir'), 'utf8');
  result.nodeCheckout = nodeCheckout;
  assert.notEqual(nodeCheckout, run.skillsSourceOverride!.resolvedPath, 'not the gateway path');
  assert.match(
    nodeCheckout,
    new RegExp(`/skills-overrides/ref-${loop2Sha}-[0-9a-f]{16}/checkout$`),
  );
  const nodeTemplate = path.join(nodeCheckout, `templates/${templateId}.md`);
  assert.match(await readFile(nodeTemplate, 'utf8'), /Skills loop 2/);
  assert.equal((await stat(nodeTemplate)).mode & 0o222, 0, 'node copy is read-only');
  const taskDir = path.dirname(path.resolve(slotRepo, run.taskFile));
  const handoff = JSON.parse(await readFile(path.join(taskDir, 'inputs/handoff.json'), 'utf8'));
  assert.equal(handoff.executionTemplate.skillsSourceOverride.resolvedSha, loop2Sha);
  // The node's task init stamps the template it selected.
  const slotHandoff = JSON.parse(
    await readFile(
      path.join(slotRepo, '.task/feat', path.basename(taskDir), 'inputs/handoff.json'),
      'utf8',
    ),
  );
  assert.equal(
    slotHandoff.executionTemplate.sha256,
    createHash('sha256')
      .update(await readFile(nodeTemplate))
      .digest('hex'),
  );
  const cacheDir = path.resolve(nodeCheckout, '../..');
  assert.deepEqual(
    (await readdir(cacheDir)).filter((name) => name.startsWith('.tmp-')),
    [],
  );

  await stack.connection().call('run.cancel', { runId: run.id }, { timeoutMs: 180_000 });
  await chmod(nodeTemplate, 0o600);
  await appendFile(nodeTemplate, 'tampered\n');
  // `bindOnly` without a run to bind is a full prepare, so it needs the node copy as well.
  for (const options of [{}, { bindOnly: true }]) {
    const refusal = await stack
      .connection()
      .call(
        'slot.prepare',
        { slotId: slot, skillsRef: 'loop-2', ...options },
        { timeoutMs: 120_000 },
      )
      .then(() => undefined, String);
    result.refusal = refusal;
    assert.match(refusal ?? 'prepare succeeded', /stale or mutated/);
  }
  result.status = 'PASS';
} catch (error) {
  result.error = error instanceof Error ? error.stack : String(error);
  console.error(result.error);
} finally {
  await cleanup();
}
console.log(`${result.status} ${evidence}`);
