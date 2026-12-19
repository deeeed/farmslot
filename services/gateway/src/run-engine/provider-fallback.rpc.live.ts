// Opt-in proof of operator-approved provider fallback on a private gateway, root and tmux server.
// Codex is exhausted only in this root's own ledger; seats, quota and model catalogs are read live.
// The approved case starts one real Pi worker on a self-hosted model and cancels it.
// Name the model the local provider is serving now; its catalog also lists unloaded ones.
// FARMSLOT_PROVIDER_FALLBACK_LIVE=1 FARMSLOT_PROVIDER_FALLBACK_PROOF_OUT=<file> \
//   FARMSLOT_PROVIDER_FALLBACK_LOCAL_MODEL=localsparks/<model> \
//   node --import tsx --test src/run-engine/provider-fallback.rpc.live.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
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
const SLOTS = ['personal', 'employer', 'outage', 'login'] as const;
const projectOf = (slot: (typeof SLOTS)[number]) =>
  slot === 'personal' ? 'fallback-personal' : 'fallback-employer';
const RESETS_AT = new Date(Date.now() + 3 * 60 * 60_000).toISOString();

test(
  'a provider fallback waits for the operator and never leaves its privacy tier',
  {
    timeout: 420_000,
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
    /** What the approved model answered, from the session Pi itself recorded for this slot. */
    const sessionsRoot = path.join(homedir(), '.pi/agent/sessions');
    const sessionDirectory = (slotId: string) =>
      path.join(sessionsRoot, `-${path.join(root, slotId).replaceAll('/', '-')}--`);
    t.after(() =>
      Promise.all(
        SLOTS.map((slotId) => rm(sessionDirectory(slotId), { recursive: true, force: true })),
      ),
    );
    const workerReply = async (slotId: string) => {
      const deadline = Date.now() + 90_000;
      for (;;) {
        const directory = sessionDirectory(slotId);
        const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return []; // Pi has not started its session yet.
          throw error;
        });
        for (const file of files) {
          const lines = (await readFile(path.join(directory, file), 'utf8')).split('\n');
          // The last line may still be half written.
          for (const line of lines.slice(0, -1)) {
            const { message } = JSON.parse(line);
            if (message?.role !== 'assistant' || message.stopReason === 'error') continue;
            assert.equal(`${message.provider}/${message.model}`, localModel);
            return { provider: message.provider, model: message.model, stop: message.stopReason };
          }
        }
        assert.ok(Date.now() < deadline, `${slotId}: the approved model never answered`);
        await delay(250, undefined, { signal: t.signal });
      }
    };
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
    const outage = await createAt('outage', 'monitor', {
      runner: 'pi',
      model: litellm.slice('fallback:pi:'.length),
    });
    // Pi's own auth check finds no such provider, so this dispatch fails before any launch.
    const login = await createAt('login', 'dispatch', { runner: 'pi', model: 'absent/model' });
    // These three reach worker preflight, which needs their task installed on the slot.
    await Promise.all(
      [employer, outage, login].map((id) => initializeExistingTaskRuntime(getRun(id)!)),
    );
    const loginDriver = startRun(login);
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
    await answer(outage, outageCard, sparks.id);

    // Both approvals dispatch side by side.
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
    const employerReply = await workerReply('employer');
    // Moving the run by hand later is a new choice: that dispatch does not carry the approval.
    const other = employerTargets.find(({ provider }) => provider !== sparks.provider)!;
    await fixture.client.call(Methods.RUN_REPLAY_STEP, {
      runId: employer,
      stepName: 'dispatch',
      runner: other.runner,
      model: other.model,
    });
    const moved = await until(
      employer,
      'manual replay',
      (run) =>
        run.metrics.model === other.model &&
        run.steps.find(({ name }) => name === 'dispatch')?.status === 'done',
    );
    const movedOutputs = moved.steps.find(({ name }) => name === 'dispatch')?.outputs;
    assert.equal(movedOutputs?.providerFallback, undefined);
    assert.equal(moved.providerFallbacks?.find(({ id }) => id === receipt.id)?.outcome, 'approved');
    await fixture.client.call(Methods.RUN_CANCEL, { runId: employer, reason: 'Fixture cleanup' });

    // A provider Pi cannot log in to holds the dispatch on a card instead of failing the run.
    const loginHeld = await until(login, 'login card', (run) => Boolean(openCard(run)));
    const loginCard = openCard(loginHeld)!;
    assert.equal(loginHeld.providerFallbacks?.at(-1)?.cause, 'runner_unavailable');
    assert.match(loginCard.description, /authentication failed before dispatch/);
    assert.ok(targetsOf(loginCard).some(({ tier }) => tier === 'local'));
    await answer(login, loginCard, 'cancel-run');
    await until(login, 'login cancel', (run) => run.status === 'cancelled');
    await loginDriver;

    // The outage approval reached the model too.
    const switched = await until(
      outage,
      'approved outage dispatch',
      (run) =>
        run.metrics.model === sparks.model &&
        run.steps.find(({ name }) => name === 'dispatch')?.status === 'done',
    );
    await monitoring;
    assert.equal(switched.providerFallbacks?.at(-1)?.answer?.target?.id, sparks.id);
    const outageReply = await workerReply('outage');
    await fixture.client.call(Methods.RUN_CANCEL, { runId: outage, reason: 'Fixture cleanup' });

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
        ['pending', 'approved'],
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
          employer: { card: card(employerCard), receipt, reply: employerReply },
          outage: { card: card(outageCard), reply: outageReply },
          login: { card: card(loginCard) },
          seat: { card: card(seatCard) },
          root,
        },
        null,
        2,
      )}\n`,
    );
  },
);
