// Opt-in proof of operator-approved provider fallback on a private gateway, root and tmux server.
// Codex is exhausted only in this root's own ledger; seats, quota and model catalogs are read live.
// The approved case starts one real Pi worker on a self-hosted model and cancels it.
// Name the model the local provider is serving now; its catalog also lists unloaded ones.
// FARMSLOT_PROVIDER_FALLBACK_LIVE=1 FARMSLOT_PROVIDER_FALLBACK_PROOF_OUT=<file> \
//   FARMSLOT_PROVIDER_FALLBACK_LOCAL_MODEL=localsparks/<model> \
//   node --import tsx --test src/run-engine/provider-fallback.rpc.live.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  Events,
  FLOW_STEPS,
  Methods,
  type PrivacyTier,
  type Run,
  type RunDecision,
  type RunProviderFallbackPayload,
} from '@farmslot/protocol';

import { createNativeProofFixture } from '../runtime/native-proof-fixture.live-support.js';

/** One slot per case, each in a project of the tier it proves. */
const SLOTS = ['personal', 'employer', 'outage'] as const;
const projectOf = (slot: (typeof SLOTS)[number]) =>
  slot === 'personal' ? 'fallback-personal' : 'fallback-employer';
const RESETS_AT = new Date(Date.now() + 3 * 60 * 60_000).toISOString();

test(
  'a provider fallback waits for the operator and never leaves its privacy tier',
  {
    timeout: 300_000,
  },
  async (t) => {
    assert.equal(process.env.FARMSLOT_PROVIDER_FALLBACK_LIVE, '1');
    const output = process.env.FARMSLOT_PROVIDER_FALLBACK_PROOF_OUT;
    assert.ok(output, 'set a retained evidence file');
    const localModel = process.env.FARMSLOT_PROVIDER_FALLBACK_LOCAL_MODEL;
    assert.ok(localModel, 'name the local model being served');
    const root = await realpath(await mkdtemp('/tmp/l42-'));
    for (const directory of ['pool', 'services', 'projects', 'bin'])
      await mkdir(path.join(root, directory), { recursive: true });
    // The worker launch resolves farm code from the root; teardown never follows these links.
    const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
    for (const name of ['package.json', 'packages', 'schemas', 'scripts', 'node_modules'])
      await symlink(path.join(checkout, name), path.join(root, name));
    await symlink(path.join(checkout, 'services/gateway'), path.join(root, 'services/gateway'));
    await writeFile(path.join(root, 'CLAUDE.md'), '# Disposable fallback proof\n');
    const socket = path.join(root, 'tmux.sock');
    const which = (name: string) => execFileSync('which', [name], { encoding: 'utf8' }).trim();
    const realTmux = which('tmux');
    await writeFile(
      path.join(root, 'bin/tmux'),
      `#!/bin/sh\nexec '${realTmux}' -S '${socket}' "$@"\n`,
      { mode: 0o755 },
    );
    const tmux = (...args: string[]) =>
      execFileSync(realTmux, ['-S', socket, ...args], { encoding: 'utf8' }).trim();
    tmux('new-session', '-d', '-s', 'keepalive');
    t.after(() => tmux('kill-server'));
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    process.env.PATH = path.join(root, 'bin') + path.delimiter + process.env.PATH;
    process.env.FARMSLOT_HOME = path.join(root, 'home');
    process.env.FARMSLOT_DISPATCH_PRESSURE_ADMISSION = 'off';
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        [
          ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'],
          ...['-c', 'commit.gpgsign=false', ...args],
        ],
        { cwd, encoding: 'utf8', stdio: 'pipe' },
      ).trim();
    const origin = path.join(root, 'origin');
    await mkdir(origin);
    git(origin, 'init', '-q', '-b', 'main');
    await writeFile(path.join(origin, '.gitignore'), '.agent/\n.task/\n');
    await writeFile(path.join(origin, 'README.md'), 'Fixture.\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-qm', 'test: fixture');
    for (const slot of SLOTS) git(root, 'clone', '-q', origin, slot);
    const writeProject = async (name: string, privacyTier: PrivacyTier) => {
      const templates = path.join(root, 'projects', name, 'templates');
      for (const kind of ['worker', 'prompts'])
        await mkdir(path.join(templates, kind), { recursive: true });
      await writeFile(path.join(templates, 'worker/dev.md'), '# Task\n\n- [ ] Reply READY\n');
      await writeFile(path.join(templates, 'prompts/worker-dispatch.md'), 'Read {{task_file}}.\n');
      await writeFile(
        path.join(root, 'projects', name, 'project.json'),
        JSON.stringify({
          name,
          repo_url: origin,
          default_branch: 'main',
          privacy_tier: privacyTier,
          paths: { runtime_dir: '.agent', artifact_dir: '.task' },
          hooks: {},
          execution_templates: { sources: [] },
          review: { enabled: false },
        }),
      );
    };
    await writeProject('fallback-personal', 'personal');
    await writeProject('fallback-employer', 'employer');
    await writeFile(
      path.join(root, 'pool/fixture.json'),
      JSON.stringify({
        machine: hostname(),
        host: 'localhost',
        ssh_user: userInfo().username,
        os: process.platform,
        platform: 'cli',
        claude_path: which('claude'),
        codex_path: which('codex'),
        pi_path: which('pi'),
        project: 'fallback-employer',
        slots: SLOTS.map((id) => ({
          id,
          project: projectOf(id),
          enabled: true,
          mode: 'dispatch',
          repo: path.join(root, id),
          session: id,
        })),
      }),
    );
    process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');
    await writeFile(
      process.env.FARMSLOT_TEST_STATUS_FILE,
      JSON.stringify({
        slots: SLOTS.map((slot) => ({
          slot,
          machine: hostname(),
          project: projectOf(slot),
          platform: 'cli',
          lifecycle: 'ready',
          phase: null,
          agent: 'idle',
          slot_epoch: 1,
        })),
      }),
    );

    const fixture = await createNativeProofFixture(t, root);
    // The approval's replay must start the production engine, as it does outside tests.
    delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    const { markAccountExhausted, recordAccountSuccess, exhaustionLedgerPath } =
      await import('../runners/usage-exhaustion-ledger.js');
    assert.ok(exhaustionLedgerPath().startsWith(root), 'the exhaustion ledger is this proof own');
    markAccountExhausted({ label: 'ambient', provider: 'codex', resetsAt: RESETS_AT });
    const { createRun, getRun, updateRun } = await import('../runs/store.js');
    const { updateSlotStatus } = await import('../core/index.js');
    const { getOrchestratorTaskRoot } = await import('../core/config.js');
    const { initRunEngine, startRun } = await import('./orchestrator.js');
    const { monitorRun } = await import('./run-monitor.js');
    const { initializeExistingTaskRuntime } = await import('../tasks/existing-runtime.js');
    const { initRunMonitor } = await import('./run-monitor/runtime.js');
    const { RunnerExecutionError } = await import('../runners/runner-execution-error.js');
    const events: RunProviderFallbackPayload[] = [];
    const record = (event: string, payload: unknown) => {
      if (event === Events.RUN_PROVIDER_FALLBACK)
        events.push(structuredClone(payload as RunProviderFallbackPayload));
    };
    initRunEngine(record);
    initRunMonitor(record);
    // Offers come from the engine above; answers are broadcast to connected clients.
    const watcher = await fixture.client.connect();
    t.after(() => watcher.close());
    watcher.onEvent(({ event, payload }) => record(event, payload));

    const listCatalog = () =>
      fixture.client.call<{ models: Array<{ id: string }> }>(Methods.RUNNER_MODEL_CATALOG, {
        runner: 'pi',
      });
    // A busy host can miss a provider's short discovery window, so list again before judging.
    let catalog = await listCatalog();
    const listed = (provider: string) =>
      catalog.models.some(({ id }) => id.startsWith(`${provider}/`));
    for (let attempt = 0; attempt < 8 && !(listed('litellm') && listed('localsparks')); attempt++)
      catalog = await listCatalog();
    assert.ok(listed('litellm'), 'the host lists an employer model to refuse');
    assert.ok(listed('localsparks'), 'the host lists a self-hosted model to offer');

    const read = async (runId: string) =>
      (await fixture.client.call<{ run: Run }>(Methods.RUN_GET, { runId })).run;
    const until = async (runId: string, label: string, accept: (run: Run) => boolean) => {
      const deadline = Date.now() + 90_000;
      for (;;) {
        const run = await read(runId);
        if (accept(run)) return run;
        if (Date.now() > deadline || run.status === 'failed' || run.error?.startsWith('Provider'))
          assert.fail(`${label}: ${run.status} ${run.error ?? ''} ${JSON.stringify(run.steps)}`);
        await delay(150, undefined, { signal: t.signal });
      }
    };
    const openCard = (run: Run): RunDecision | undefined =>
      run.decisions.find(
        (decision) => !decision.resolvedAt && decision.payload?.kind === 'provider_fallback',
      );
    const targetsOf = (card: RunDecision) => {
      assert.ok(card.payload?.kind === 'provider_fallback');
      return card.payload.targets;
    };
    const answer = (runId: string, card: RunDecision, actionId: string) =>
      fixture.client.call(Methods.RUN_RESOLVE_DECISION, { runId, decisionId: card.id, actionId });
    let ticket = 4200;
    const createAt = async (
      slotId: (typeof SLOTS)[number],
      step: 'dispatch' | 'monitor',
      worker: { runner: string; model: string },
    ) => {
      const run = createRun({
        project: projectOf(slotId),
        flowType: 'dev',
        mode: 'autonomous',
        ticketOrPr: `PROJ-${ticket++}`,
        slotId,
        completionPolicy: 'artifact-only',
        ...worker,
      });
      await updateSlotStatus(slotId, {
        current_run_id: run.id,
        lifecycle: 'busy',
        phase: 'working',
      });
      const taskFile = path.join(
        getOrchestratorTaskRoot(projectOf(slotId)),
        'dev',
        run.id,
        'TASK.md',
      );
      await mkdir(path.dirname(taskFile), { recursive: true });
      await writeFile(
        taskFile,
        '# Worker: dev\n\n**Branch:** main\n\nReply READY, then stop. Do not edit files.\n',
      );
      updateRun(run.id, {
        status: step === 'monitor' ? 'monitoring' : 'created',
        branch: 'main',
        taskFile,
        recordedEvidenceContractVersion: 0,
        steps: FLOW_STEPS.dev.map((name) => ({
          name,
          status:
            FLOW_STEPS.dev.indexOf(name) < FLOW_STEPS.dev.indexOf(step)
              ? 'done'
              : name === step && step === 'monitor'
                ? 'running'
                : 'pending',
        })),
      });
      return run.id;
    };

    const worker = { runner: 'codex', model: 'gpt-6.2-astra' };
    const litellm = `fallback:pi:${catalog.models.find(({ id }) => id.startsWith('litellm/'))!.id}`;
    const personal = await createAt('personal', 'dispatch', worker);
    const employer = await createAt('employer', 'dispatch', worker);
    // Only the approved case launches a worker, so only its task is installed on the slot.
    await initializeExistingTaskRuntime(getRun(employer)!);
    const outage = await createAt('outage', 'monitor', {
      runner: 'pi',
      model: litellm.slice('fallback:pi:'.length),
    });
    const personalDriver = startRun(personal);
    const employerDriver = startRun(employer);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const monitorOutage = (runId: string, slotId: (typeof SLOTS)[number], message: string) =>
      monitorRun(runId, slotId, controller.signal, {
        workerStatus: async () => {
          throw new RunnerExecutionError(message);
        },
      });
    const monitoring = monitorOutage(outage, 'outage', 'Employer gateway returned 503.');

    // Personal work: other personal seats and local are offered, LiteLLM never is.
    const held = await until(personal, 'personal card', (run) => Boolean(openCard(run)));
    const personalCard = openCard(held)!;
    const personalTargets = targetsOf(personalCard);
    assert.equal(held.steps.find(({ name }) => name === 'dispatch')?.status, 'running');
    assert.equal(held.metrics.runner, 'codex', 'an open card switched nothing');
    assert.ok(!tmux('list-sessions', '-F', '#{session_name}').includes('personal'));
    assert.ok(personalTargets.some(({ tier }) => tier === 'personal'));
    assert.ok(personalTargets.some(({ provider }) => provider === 'localsparks'));
    assert.ok(personalTargets.every(({ tier }) => tier !== 'employer'));
    assert.deepEqual(
      held.providerFallbacks?.at(-1)?.refused.map(({ provider }) => provider),
      ['litellm'],
    );
    await assert.rejects(answer(personal, personalCard, litellm), /Action not found/);
    // The tier is read again at approval: work reclassified while the card waits is refused.
    await writeProject('fallback-personal', 'employer');
    const personalSeat = personalTargets.find(({ tier }) => tier === 'personal')!;
    await assert.rejects(
      answer(personal, personalCard, personalSeat.id),
      /privacy tier no longer allows/,
    );
    assert.ok(openCard(await read(personal)), 'a refused approval leaves the card open');
    await answer(personal, personalCard, 'cancel-run');
    const cancelled = await until(personal, 'cancel', (run) => run.status === 'cancelled');
    assert.equal(cancelled.providerFallbacks?.at(-1)?.outcome, 'declined');
    await personalDriver;

    // Employer work: only self-hosted targets. The approval dispatches for real.
    const employerHeld = await until(employer, 'employer card', (run) => Boolean(openCard(run)));
    const employerCard = openCard(employerHeld)!;
    const employerTargets = targetsOf(employerCard);
    assert.ok(employerTargets.length > 0);
    assert.ok(employerTargets.every(({ tier }) => tier === 'local'));
    assert.ok(
      employerHeld.providerFallbacks!.at(-1)!.refused.some(({ tier }) => tier === 'personal'),
    );
    const sparks = employerTargets.find(({ model }) => model === localModel)!;
    await answer(employer, employerCard, sparks.id);
    const dispatched = await until(
      employer,
      'approved dispatch',
      (run) => run.steps.find(({ name }) => name === 'dispatch')?.status === 'done',
    );
    await employerDriver;
    assert.equal(dispatched.metrics.runner, sparks.runner);
    assert.equal(dispatched.metrics.model, sparks.model);
    const receipt = dispatched.providerFallbacks!.at(-1)!;
    assert.equal(receipt.outcome, 'approved');
    assert.equal(receipt.requested.provider, 'codex');
    assert.equal(receipt.answer?.target?.id, sparks.id);
    assert.equal(receipt.answer?.principalId, fixture.person.id);
    const stepReceipt = dispatched.steps.find(({ name }) => name === 'dispatch')?.outputs;
    assert.deepEqual(stepReceipt?.providerFallback, receipt);
    const workerPanes = tmux('list-panes', '-a', '-F', '#{session_name} #{pane_current_command}');
    assert.match(workerPanes, /^employer /m);
    await fixture.client.call(Methods.RUN_CANCEL, { runId: employer, reason: 'Fixture cleanup' });

    // Employer LiteLLM down mid-run: the monitor card offers local and refuses every seat.
    const outageHeld = await until(outage, 'outage card', (run) => Boolean(openCard(run)));
    const outageCard = openCard(outageHeld)!;
    assert.equal(outageCard.type, 'monitor_runner_unavailable');
    assert.ok(targetsOf(outageCard).length > 0);
    assert.ok(targetsOf(outageCard).every(({ tier }) => tier === 'local'));
    assert.deepEqual(
      outageCard.actions.map(({ id }) => id),
      ['continue', ...targetsOf(outageCard).map(({ id }) => id), 'abort'],
    );
    await answer(outage, outageCard, 'abort');
    await until(outage, 'outage abort', (run) => run.status === 'cancelled');
    await monitoring;

    // A seat whose vendor reports usage shows what is left and when it resets.
    await writeProject('fallback-personal', 'personal');
    recordAccountSuccess({ label: 'ambient' });
    const seat = await createAt('personal', 'monitor', { runner: 'claude', model: 'opus' });
    const seatMonitoring = monitorOutage(seat, 'personal', 'Provider returned 529.');
    const seatHeld = await until(seat, 'seat card', (run) => Boolean(openCard(run)));
    const seatCard = openCard(seatHeld)!;
    const codexSeat = targetsOf(seatCard).find(({ provider }) => provider === 'codex');
    assert.equal(typeof codexSeat?.quota?.remainingPercent, 'number');
    assert.match(
      seatCard.actions.find(({ id }) => id === codexSeat?.id)!.description!,
      /^codex · seat ambient, \d+% left, resets in /,
    );
    await answer(seat, seatCard, 'abort');
    await until(seat, 'seat abort', (run) => run.status === 'cancelled');
    await seatMonitoring;

    const persisted: Run = JSON.parse(
      await readFile(path.join(root, 'runs', `${employer}.json`), 'utf8'),
    );
    assert.deepEqual(
      persisted.providerFallbacks?.find(({ id }) => id === receipt.id),
      receipt,
      'the receipt is durable',
    );
    assert.deepEqual(
      [personal, employer, outage].map((id) =>
        events.filter(({ runId }) => runId === id).map((event) => event.receipt.outcome),
      ),
      [
        ['pending', 'declined'],
        ['pending', 'approved'],
        ['pending', 'declined'],
      ],
    );
    assert.equal(getRun(personal)?.metrics.runner, 'codex');
    const card = (decision: RunDecision) => ({
      type: decision.type,
      description: decision.description,
      actions: decision.actions,
    });
    await writeFile(
      output,
      `${JSON.stringify(
        {
          status: 'PASS',
          personal: { card: card(personalCard), receipt: cancelled.providerFallbacks },
          employer: { card: card(employerCard), receipt, workerPanes },
          outage: { card: card(outageCard) },
          seat: { card: card(seatCard) },
          root,
        },
        null,
        2,
      )}\n`,
    );
  },
);
