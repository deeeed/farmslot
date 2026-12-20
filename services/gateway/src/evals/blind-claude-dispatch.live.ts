// Live: three blind Claude trials in a row on one disposable slot, through eval.trial.start and the
// real run engine. Two fail before their prompt and must hand the slot back by themselves; the
// third runs real Claude under Seatbelt. The model API is a local stand-in with a synthetic login.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  type EvalExperimentManifest,
  type EvalTrialStartResult,
  Methods,
  type Run,
  type RunGetResult,
} from '@farmslot/protocol';

import { modelApi } from './claude-model-api.test-support.js';

const isolated = process.platform === 'darwin' && !process.env.TMUX;

const PROJECT = 'blind-dispatch-fixture';
const SLOT = 'blind-dispatch-slot';
/** The other admitted login is `ANTHROPIC_API_KEY`, which Claude asks about in a fresh home. */
const LOGIN = process.env.BLIND_CLAUDE_LOGIN ?? 'CLAUDE_CODE_OAUTH_TOKEN';
const FAKE_LOGIN = 'FAKE_SECRET-blind-dispatch-login';
/** Comma-separated scenarios to run, so each can have its own process; all of them by default. */
const selected = process.env.BLIND_CLAUDE_SCENARIOS?.split(',');
const scenario = (name: string) => ({ skip: selected ? !selected.includes(name) : false });

/** Inside the worker: reports only whether each operator store opens, never its content. */
const PROBE = [
  'for p in "$HOME/.claude/settings.json" "$HOME/.claude" "$HOME/Library/Keychains" "$CLAUDE_CONFIG_DIR/.."; do',
  'if [ -d "$p" ]; then out=$(/bin/ls "$p" 2>&1 >/dev/null); else out=$(/bin/cat "$p" 2>&1 >/dev/null); fi;',
  'case "$out" in *"Operation not permitted"*) echo "DENIED $p";; *) echo "OPEN $p";; esac; done;',
  'echo "CONFIG $CLAUDE_CONFIG_DIR SEATBELT $FARMSLOT_BLIND_SEATBELT"',
].join(' ');

test(
  'blind Claude trials start unattended, and one that never gets its prompt returns the slot',
  { skip: !isolated, timeout: 1_500_000 },
  async (t) => {
    const claude = execFileSync('/usr/bin/which', ['claude'], { encoding: 'utf8' }).trim();
    const code = fileURLToPath(new URL('../../../../', import.meta.url));
    // Below HOME, as real slots are: temporary directories have their own sandbox rules. No
    // fixture path names the runner, since its liveness probe matches command lines.
    const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-dispatch-')));
    const repo = path.join(root, 'ws/product');
    const write = (file: string, content: string, mode = 0o600) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), content, { mode });
    };
    for (const name of ['scripts', 'packages', 'services', 'schemas', 'node_modules', 'CLAUDE.md'])
      symlinkSync(path.join(code, name), path.join(root, name));
    const api = await modelApi(t, PROBE);
    const pool = (claudePath: string) =>
      write(
        'pool/fixture.json',
        JSON.stringify({
          machine: 'local',
          host: 'localhost',
          ssh_user: os.userInfo().username,
          project: PROJECT,
          platform: 'cli',
          claude_path: claudePath,
          dispatch_cmd: 'cd {repo} && {claude_path} {safety_flags}',
          env: { ANTHROPIC_BASE_URL: api.url },
          slots: [{ id: SLOT, enabled: true, repo, session: SLOT }],
        }),
      );
    pool(claude);
    const projectDir = `projects/${PROJECT}`;
    write(
      `${projectDir}/project.json`,
      JSON.stringify({
        name: PROJECT,
        default_branch: 'main',
        task_dir: 'tasks',
        paths: { runtime_dir: '.agent', artifact_dir: '.task' },
        hooks: { health_check: 'test -f .agent/seed.txt' },
        fixtures: { templates: [{ src: 'seed.txt', dst: '{{runtime_dir}}/seed.txt' }] },
        review: { enabled: false },
        execution_templates: { sources: [] },
        prepare: {
          default: 'fixture',
          compatibility_profile: 'fixture',
          profiles: { fixture: { label: 'Fixture', phases: ['git', 'fixtures', 'health'] } },
        },
      }),
    );
    write(
      `${projectDir}/templates/prompts/worker-dispatch.md`,
      readFileSync(
        path.join(code, 'projects/farmslot-farm/templates/prompts/worker-dispatch.md'),
        'utf8',
      ),
    );
    write(`${projectDir}/fixtures/seed.txt`, 'Required runtime fixture\n');
    write(
      `${projectDir}/templates/worker/dev.md`,
      '---\nplatforms: [cli]\n---\n# Fixture task\n\n- [ ] 1. Report the sandbox probe.\n',
    );
    // Launches that start and never take the prompt. A login screen fails as soon as dispatch reads
    // it; a silent launcher waits out both 120s ready deadlines, as the halted trials did.
    const silent = process.env.BLIND_CLAUDE_FULL_TIMEOUT === '1';
    const broken = path.join(root, 'broken-launcher');
    write(
      'broken-launcher',
      `#!/bin/sh\necho '${silent ? 'starting' : 'Not logged in. Please run /login'}'\nexec sleep 600\n`,
      0o755,
    );

    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();
    mkdirSync(repo, { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(path.join(repo, 'value.ts'), 'export const value = 1;\n');
    writeFileSync(path.join(repo, '.gitignore'), '.agent/\n.task/\ntasks/\n');
    git('add', '.');
    git('commit', '-qm', 'test: base');
    const baseSha = git('rev-parse', 'HEAD');
    const remote = path.join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    git('remote', 'add', 'origin', remote);
    // The reference answer never reaches the remote; origin/main moves past the trial base.
    git('checkout', '-q', '--detach');
    writeFileSync(path.join(repo, 'value.ts'), 'export const value = 2;\n');
    git('commit', '-qam', 'test: reference answer');
    const headSha = git('rev-parse', 'HEAD');
    const referenceDiff = git('diff', baseSha, headSha) + '\n';
    git('checkout', '-q', 'main');
    writeFileSync(path.join(repo, 'newer.ts'), 'export const newer = true;\n');
    git('add', '.');
    git('commit', '-qm', 'test: advance main');
    git('push', '-q', '-u', 'origin', 'main');
    // An earlier run's own leftover branch is not this fix's to delete.
    git('branch', 'feat/eval-earlier-run', baseSha);
    const mainSha = git('rev-parse', 'origin/main');

    process.env.FARMSLOT_HOME = path.join(root, 'home');
    process.env.NODE_TEST_CONTEXT = '1';
    process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');
    write(
      'status.json',
      JSON.stringify({
        checkedAt: new Date().toISOString(),
        slots: [
          {
            slot: SLOT,
            machine: 'local',
            platform: 'cli',
            project: PROJECT,
            enabled: true,
            dispatchable: true,
            lifecycle: 'ready',
            phase: null,
            branch: 'main',
            current_run_id: null,
            slot_epoch: 1,
            health: {},
          },
        ],
      }),
    );
    // A private tmux server whose shells skip the operator's startup files, so no real login loads.
    // Its directory is new, so teardown can only ever stop the server started here.
    const tmuxDir = realpathSync(mkdtempSync('/tmp/bct-'));
    process.env.TMUX_TMPDIR = tmuxDir;
    const socket = path.join(tmuxDir, `tmux-${process.getuid!()}`, 'default');
    mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(root, 'zdotdir'));
    const serverEnv = {
      PATH: process.env.PATH,
      HOME: os.homedir(),
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      SHELL: '/bin/zsh',
      TERM: 'xterm-256color',
      ZDOTDIR: path.join(root, 'zdotdir'),
      TMUX_TMPDIR: tmuxDir,
    };
    const tmux = (...args: string[]) =>
      spawnSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], {
        env: serverEnv,
        encoding: 'utf8',
      });
    t.after(() => {
      tmux('kill-server');
      rmSync(tmuxDir, { recursive: true, force: true });
    });
    assert.equal(tmux('new-session', '-d', '-s', 'keeper', '-x', '160', '-y', '50').status, 0);

    const { createNativeProofFixture } =
      await import('../runtime/native-proof-fixture.live-support.js');
    const fixture = await createNativeProofFixture(t, root);
    const client = await fixture.client.connect();
    t.after(() => client.close());
    delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    const { broadcastEvent } = await import('../server.js');
    const { initRunEngine } = await import('../run-engine/orchestrator.js');
    initRunEngine(broadcastEvent);
    const { writeEvalExperimentManifest, writeResultPackageManifest } =
      await import('./package-store.js');
    const { makeEvalResultPackage } = await import('../run-engine/test-fixtures.js');

    // The experiment a git-ref reference produces, outside every worker-visible path.
    const experiment = path.join(root, 'experiment');
    mkdirSync(path.join(experiment, 'inputs'), { recursive: true });
    writeFileSync(path.join(experiment, 'inputs/reference-diff.txt'), referenceDiff);
    const source = { kind: 'git-ref' as const, ref: headSha, baseSha, headSha };
    const referencePackagePath = path.join(experiment, 'artifacts/reference.json');
    const reference = await writeResultPackageManifest(
      referencePackagePath,
      makeEvalResultPackage({
        role: 'reference',
        project: PROJECT,
        taskProfile: 'dev',
        source,
        packageId: 'reference-package-fixture',
        packageHash: '',
        baseline: { source: 'local-git', baseSha, capturedAt: new Date().toISOString() },
        diff: {
          source: 'artifact',
          available: true,
          kind: 'contribution',
          baseSha,
          headSha,
          files: 1,
          additions: 1,
          deletions: 1,
          artifactPath: 'inputs/reference-diff.txt',
        },
      }),
    );
    const experimentManifestPath = path.join(experiment, 'artifacts/experiment-manifest.json');
    const manifest: EvalExperimentManifest = {
      version: 1,
      kind: 'eval-experiment',
      experimentId: 'experiment-blind-dispatch',
      experimentKey: 'a1'.repeat(16),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      project: PROJECT,
      familyId: 'experiment-blind-dispatch',
      case: {
        caseId: 'case',
        source,
        taskProfile: 'dev',
        problemStatement: 'Report what the sandbox probe prints.',
        objectiveHash: reference.objectiveHash,
        referencePackageId: reference.packageId,
        referencePackageHash: reference.packageHash,
        referencePackagePath,
      },
      rubric: { taskProfile: 'dev', rubricId: 'rubric', rubricVersion: '1', requiredEvidence: [] },
      candidateStrategies: [],
      trials: [],
      missingData: [],
    };
    await writeEvalExperimentManifest(experimentManifestPath, manifest);

    const getRun = async (runId: string): Promise<Run> =>
      (await client.call<RunGetResult>(Methods.RUN_GET, { runId })).run;
    const until = async <T>(what: string, ms: number, read: () => Promise<T | undefined>) => {
      for (const deadline = Date.now() + ms; Date.now() < deadline; await delay(500)) {
        const value = await read();
        if (value !== undefined) return value;
      }
      const pane = tmux('capture-pane', '-p', '-J', '-t', `${SLOT}:`).stdout.trim();
      throw new Error(`Timed out waiting for ${what}. Worker pane:\n${pane.slice(-2_000)}`);
    };
    const startTrial = async (trialId: string) => {
      const started = await client.call<EvalTrialStartResult>(Methods.EVAL_TRIAL_START, {
        project: PROJECT,
        experimentManifestPath,
        axes: { template: { path: 'templates/worker/dev.md' } },
        isolation: 'capsule',
        review: false,
        runner: 'claude',
        model: 'haiku',
        // What halted the original trials: bypass mode asks for acceptance in a fresh home.
        safetyTier: 'dangerous',
        prepareProfile: 'fixture',
        slotId: SLOT,
        trialId,
      });
      assert.ok(started.run, 'the trial created its run');
      return started.run.id;
    };
    const { readSlotRow } = await import('../core/state.js');
    const { loadFleetStatus } = await import('../fleet/state.js');
    const { enrichFleetWorkspaces } = await import('../methods/slot/workspace.js');
    const failedDispatch = async (runId: string) => {
      const run = await until(`run ${runId} to fail`, silent ? 600_000 : 300_000, async () => {
        const current = await getRun(runId);
        return current.status === 'failed' ? current : undefined;
      });
      const step = run.steps.find((entry) => entry.status === 'failed');
      t.diagnostic(
        `steps: ${run.steps
          .filter((entry) => entry.startedAt && entry.completedAt)
          .map(
            (entry) =>
              `${entry.name} ${Date.parse(entry.completedAt!) - Date.parse(entry.startedAt!)}ms`,
          )
          .join(', ')}`,
      );
      assert.equal(step?.name, 'dispatch', run.error ?? '');
      return { run, step };
    };
    /** The slot as the next dispatch needs it, with nobody having refreshed it. */
    const assertReturnedByItself = async (label: string, run: Run) => {
      assert.match(run.branch ?? '', /^feat\/eval-/u);
      const row = await until(`${label}: the slot to return to ready`, 60_000, async () => {
        const current = await readSlotRow(SLOT);
        return current?.lifecycle === 'ready' && !current.current_run_id ? current : undefined;
      });
      assert.equal(row.cleanup_run_id ?? null, null);
      assert.equal(row.held_reason ?? null, null);
      assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main', label);
      assert.equal(git('rev-parse', 'HEAD'), mainSha, label);
      assert.equal(git('status', '--porcelain'), '', label);
      assert.deepEqual(
        git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n'),
        ['feat/eval-earlier-run', 'main'],
        `${label}: only this run's branch is gone`,
      );
      assert.equal(
        readFileSync(path.join(repo, '.agent/seed.txt'), 'utf8'),
        'Required runtime fixture\n',
      );
      const fleet = await enrichFleetWorkspaces(await loadFleetStatus());
      const slot = fleet.slots.find((entry) => entry.slot === SLOT);
      t.diagnostic(
        `${label}: ${JSON.stringify({ lifecycle: slot?.lifecycle, branch: slot?.branch, dirtyCount: slot?.workspace?.dirtyCount, fixtures: slot?.health.fixtures, currentRunId: slot?.currentRunId, epoch: row.slot_epoch })}`,
      );
      assert.equal(slot?.lifecycle, 'ready');
      assert.equal(slot?.branch, 'main');
      assert.equal(slot?.workspace?.dirtyCount, 0);
      assert.equal(slot?.health.fixtures, 'OK');
    };

    await t.test(
      'without a login the dispatch fails fast with the reason',
      scenario('no-login'),
      async () => {
        const { run, step } = await failedDispatch(await startTrial('no-login'));
        t.diagnostic(`no login: ${run.error}`);
        assert.match(
          run.error ?? '',
          /Blind trial worker is not ready: Blind Claude trial has no login/u,
        );
        assert.equal(step?.outputs?.failedPhase, 'before-worker-launch');
        await assertReturnedByItself('no login', run);
      },
    );

    assert.equal(tmux('set-environment', '-g', LOGIN, FAKE_LOGIN).status, 0);

    await t.test(
      'a worker that never takes its prompt gives the slot back',
      scenario('stuck-launcher'),
      async () => {
        pool(broken);
        const { run, step } = await failedDispatch(await startTrial('stuck-launcher'));
        t.diagnostic(`stuck launcher: ${run.error?.split('\n')[0]}`);
        assert.doesNotMatch(run.error ?? '', /worker is not ready/u, 'it failed after the launch');
        assert.equal(step?.outputs?.failedPhase, 'first-worker-launch');
        await assertReturnedByItself('stuck launcher', run);
        pool(claude);
      },
    );

    await t.test(
      'real Claude starts unattended in the sandbox the stores stay out of',
      scenario('ready'),
      async () => {
        const runId = await startTrial('ready');
        const dispatched = await until('the prompt to be accepted', 300_000, async () => {
          const run = await getRun(runId);
          assert.notEqual(run.status, 'failed', run.error ?? '');
          return run.steps.find((step) => step.name === 'dispatch')?.status === 'done'
            ? run
            : undefined;
        });
        const output = await until('the Bash result to reach the model', 90_000, async () =>
          api.toolResults.at(0),
        );
        t.diagnostic(`probe: ${output.replaceAll(os.homedir(), '~')}`);
        const home = os.homedir();
        for (const store of ['.claude/settings.json', '.claude', 'Library/Keychains'])
          assert.ok(output.includes(`DENIED ${path.join(home, store)}`), store);
        const homes = path.join(root, 'ws/.farmslot-runtime/product/.blind-claude');
        // It reads its own home and cannot list the other trials'.
        assert.match(output, /DENIED \S+\/\.\./u);
        assert.doesNotMatch(output, /OPEN /u);
        assert.match(output, /SEATBELT 1/u);
        const scheme = LOGIN === 'ANTHROPIC_API_KEY' ? 'Key' : 'Bearer';
        assert.deepEqual(
          [...api.logins],
          [`${scheme} ${FAKE_LOGIN}`],
          'the admitted login was used',
        );

        const used = readdirSync(homes)
          .map((name) => path.join(homes, name))
          .filter((entry) => existsSync(path.join(entry, 'projects')));
        assert.equal(used.length, 1, 'one trial home holds the only Claude session');
        const settings = JSON.parse(readFileSync(path.join(used[0]!, 'settings.json'), 'utf8'));
        assert.equal(settings.skipDangerousModePermissionPrompt, true);
        const pane = tmux('capture-pane', '-p', '-J', '-S', '-', '-t', `${SLOT}:`).stdout;
        assert.doesNotMatch(pane, /EPERM|WARNING: Claude Code running in Bypass/u);
        const worker = dispatched.agentContexts?.at(-1);
        t.diagnostic(`session: ${worker?.runnerSessionPath?.replace(root, '<root>')}`);
        assert.ok(worker?.runnerSessionPath?.startsWith(used[0]!), 'the gateway found its session');

        await client.call(Methods.RUN_CANCEL, { runId, reason: 'Control complete' });
      },
    );

    // The login never reached anything the gateway or the trials stored.
    const leaked = spawnSync('grep', ['-rlF', FAKE_LOGIN, root], { encoding: 'utf8' }).stdout;
    assert.equal(leaked, '', `login written to ${leaked}`);
  },
);
