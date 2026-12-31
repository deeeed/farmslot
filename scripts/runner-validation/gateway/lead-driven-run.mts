// Live proof of lead-driven runs (ADR-088) on an isolated gateway: throwaway git repositories, a
// scripted Claude worker and reviewer, and the checkout-local CLI acting as the lead session.
//
// Run: yarn tsx scripts/runner-validation/gateway/lead-driven-run.mts [evidence-dir] [--hold]
// `--hold` stops before and after the first close, prints how to reach the gateway and waits for
// <evidence>/release-open and <evidence>/release-closed.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  NativeSessionReadResult,
  Run,
  RunCloseResult,
} from '../../../packages/protocol/src/index.js';
import {
  cleanupOnExit,
  type IsolatedStackParts,
  poll,
  startIsolatedStack,
  startReaper,
  stopProcess,
  writeJson as json,
} from '../lib/isolated-stack.mjs';
import {
  checkoutOf,
  git,
  holdForBrowser,
  proofCli,
  proofEnv,
  proofFailure,
  proofTmuxServer,
  leadDrivenGatewayEnv,
  proveAutonomousRefusals,
  writeLeadDrivenFixture,
} from '../lib/lead-driven-fixture.mjs';

import {
  proveInterruptedClose,
  proveLateWorkKept,
  proveStagedOnlyKeep,
} from '../lib/lead-driven-interrupted-close.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const args = process.argv.slice(2);
const hold = args.includes('--hold');
const evidence = path.resolve(
  root,
  args.find((arg) => !arg.startsWith('--')) ?? `temp/lead-driven-run/${Date.now()}`,
);
await mkdir(evidence, { recursive: true });
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'farmslot-lead-driven-')));
const tmuxDir = await mkdtemp('/tmp/ldr-');
const runnerLog = path.join(evidence, 'runner.jsonl');
const statusFile = path.join(fixture, 'status', 'farm-status.json');
const claudeHome = path.join(fixture, 'claude');
const runner = path.join(fixture, 'bin', 'claude');
const env = proofEnv({ tmuxDir, claudeHome, runnerLog, runner });
const reaper = startReaper();
const tmuxServer = proofTmuxServer(tmuxDir);
reaper.command(tmuxServer.stopArgv, { PATH: process.env.PATH });
reaper.path(fixture);
reaper.path(tmuxDir);
const parts: IsolatedStackParts = {};
let token = '';
const cleanupErrors: unknown[] = [];
const cleanup = cleanupOnExit(async () => {
  const attempt = (step: () => Promise<unknown>) =>
    step().catch((error: unknown) => cleanupErrors.push(error));
  parts.connection?.close();
  await attempt(() => stopProcess(parts.gateway));
  await attempt(tmuxServer.stop);
  await attempt(() => rm(fixture, { recursive: true, force: true }));
  await attempt(() => rm(tmuxDir, { recursive: true, force: true }));
  reaper.done();
});

const slots = ['lead-1', 'lead-2', 'lead-3', 'lead-4', 'lead-5', 'auto-1'];
const repoOf = (slot: string) => checkoutOf(fixture, slot);
const remote = path.join(fixture, 'remote.git');

const proven: Record<string, unknown> = {};
let failure: unknown;
try {
  env.FARMSLOT_CLI = await writeLeadDrivenFixture({
    root,
    fixture,
    runner,
    runnerLog,
    claudeHome,
    remote,
    statusFile,
    slots,
  });
  const gatewayEnv = leadDrivenGatewayEnv(fixture, statusFile);
  const stackOptions = { root, evidence, env, fixture, reaper, gatewayEnv };
  const stack = await startIsolatedStack(stackOptions, parts);
  const { connection } = stack;
  token = stack.token;
  const url = `ws://127.0.0.1:${stack.port}`;
  const cliArgv = ['--import', 'tsx', path.join(root, 'packages/cli/src/entry.ts'), '--url', url];
  const cliEnv = {
    ...env,
    FARMSLOT_HOME: path.join(fixture, 'home'),
    TSX_TSCONFIG_PATH: path.join(root, 'packages/cli/tsconfig.json'),
  };
  const { cli, must, refused } = proofCli(root, cliArgv, cliEnv);
  const getRun = async (runId: string) =>
    (await connection.call<{ run: Run }>('run.get', { runId })).run;
  const state = (run: Run) => run.engineState?.interactiveDev;
  const until = (runId: string, label: string, ready: (run: Run) => boolean, ms = 60_000) =>
    poll(
      label,
      async () => {
        const run = await getRun(runId);
        const stopped =
          run.status === 'failed' || run.steps.some((step) => step.status === 'failed');
        assert(!stopped, `run failed: ${run.error}`);
        return ready(run) ? run : undefined;
      },
      ms,
    ).catch(async (error: unknown) => {
      const run = await getRun(runId);
      await json(path.join(evidence, 'stuck-run.json'), run);
      throw error;
    });

  const lead = (
    await must(['chat', 'new', '--name', 'Lead', '--cwd', fixture, '--runner', 'claude'])
  ).session;
  const asLead = {
    FARMSLOT_NATIVE_SESSION_ID: lead.id,
    FARMSLOT_NATIVE_EXECUTION_NODE_ID: lead.executionNodeId,
  };
  /** What the lead has been told so far, from its own conversation. */
  const heard = async (): Promise<string> => {
    const read = await connection.call<NativeSessionReadResult>('native.session.read', {
      sessionId: lead.id,
      executionNodeId: lead.executionNodeId,
    });
    return JSON.stringify([read.events, read.commands]);
  };
  const hears = (label: string, expected: RegExp, ms = 45_000) =>
    poll(label, async () => (await heard()).match(expected)?.[0], ms);
  const create = async (slot: string, task: string, extra: string[] = []) =>
    (
      await must(
        [
          ...['run', 'create', '--interactive', '--project', 'proof', '--ticket', task],
          ...['--slot', slot, '--runner', 'claude', '--model', 'sonnet', ...extra],
        ],
        asLead,
      )
    ).run as Run;
  const waitsOnLead = (runId: string, turns: number) =>
    until(
      runId,
      `turn ${turns} to end`,
      (run) => state(run)?.waitingOn === 'lead' && (state(run)?.turnCount ?? 0) >= turns,
    );
  const tell = (runId: string, text: string, ...flags: string[]) =>
    must(['chat', 'send', '--run', runId, '--message', text, ...flags], asLead);
  /** Runs `command` in the worker's checkout through the worker, and returns its answer. */
  let turns = 1;
  const ask = async (runId: string, command: string) => {
    await tell(runId, `!sh ${command}`, '--queue');
    turns += 1;
    await waitsOnLead(runId, turns);
    const lines: Array<{ text: string; answer: string }> = (await readFile(runnerLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    // The lead is the same scripted runner, so its answers land in this log too.
    return lines.findLast((line) => line.text.includes(`!sh ${command}`))!.answer;
  };

  // Flags that contradict --interactive fail by name before anything exists.
  const base = ['run', 'create', '--interactive', '--project', 'proof', '--ticket', 'conflict'];
  proven.conflicts = [
    await refused([...base, '--mode', 'autonomous'], /conflicts with --mode autonomous/),
    await refused([...base, '--mode', 'validation'], /conflicts with --mode validation/),
    await refused([...base, '--flow-type', 'fix-bug'], /conflicts with --flow-type fix-bug/),
    await refused([...base, '--transport', 'tmux'], /conflicts with --transport tmux/),
  ];

  proven.autonomous = await proveAutonomousRefusals({ connection, until, refused, asLead });

  // 1. Start: a git-only checkout, and where the dispatch time went.
  const first = await create('lead-1', 'Greet politely');
  await waitsOnLead(first.id, 1);
  // A short first turn can end before the dispatch step is written down.
  const started = await until(first.id, 'dispatch to finish', (run) =>
    Boolean(run.steps.find((step) => step.name === 'dispatch')?.completedAt),
  );
  const prepare = started.steps.find((step) => step.name === 'prepare')!;
  const dispatch = started.steps.find((step) => step.name === 'dispatch')!;
  const timings = (dispatch.outputs as { timings?: Record<string, number> }).timings;
  assert(timings, 'dispatch names its timings');
  proven.createdToCheckoutMs = Date.parse(prepare.completedAt!) - Date.parse(started.createdAt);
  proven.dispatch = {
    totalMs: Date.parse(dispatch.completedAt!) - Date.parse(dispatch.startedAt!),
    ...timings,
  };
  assert.equal(state(started)?.leadSession?.sessionId, lead.id);

  // 2. The worker knows its run, and nobody can claim another through --env.
  const identity = await ask(
    first.id,
    'echo "$FARMSLOT_RUN_ID|$FARMSLOT_TASK_DIR"; test -f "$FARMSLOT_TASK_DIR/TASK.md" && echo task',
  );
  assert(identity.includes(first.id), `worker identity: ${identity}`);
  assert.match(identity, /\|\/.*\ntask/);
  proven.identity = identity.replaceAll(fixture, '<fixture>');
  proven.envSpoof = await refused(
    [
      'chat',
      'new',
      '--name',
      'Spoof',
      '--cwd',
      fixture,
      '--runner',
      'claude',
      '--env',
      `FARMSLOT_RUN_ID=${first.id}`,
    ],
    /FARMSLOT_RUN_ID[^"\\]*/,
  );

  // 3. The lead hears each turn end, with the last speaker named.
  proven.settlement = await hears('the settlement', /Last input came from you at [^."\\]+/);
  await must(['chat', 'send', '--run', first.id, '--message', '!sh echo from a person', '--queue']);
  turns += 1;
  await waitsOnLead(first.id, turns);
  const others = await hears('the other speaker', /Last input came from (?!you)[^."\\]+/);
  proven.otherSpeaker = others;

  // 4. A steer joins the running turn; a queued message waits for its end.
  await tell(first.id, '!hold 3000', '--queue');
  await poll(
    'the held turn',
    async () => {
      const worker = await connection.call<NativeSessionReadResult>('native.session.read', {
        runId: first.id,
      });
      return worker.session.state === 'running' ? true : undefined;
    },
    20_000,
  );
  const steer = await must(
    ['chat', 'steer', '--run', first.id, '--message', '!sh echo steered-word'],
    asLead,
  );
  assert.equal(steer.receipt.steered, true, 'the steer joined the running turn');
  turns += 1;
  const steered = await waitsOnLead(first.id, turns);
  assert.equal(state(steered)?.steerCount, 1);
  await poll(
    'the steered reply',
    async () =>
      (await readFile(runnerLog, 'utf8')).includes('"answer":"steered-word"') ? true : undefined,
    10_000,
  );
  turns = state(await waitsOnLead(first.id, turns))!.turnCount!;
  const transcript = await must(['chat', 'read', '--run', first.id, '--last', '3'], asLead);
  assert.match(JSON.stringify(transcript), /steered-word/);
  proven.steer = { steered: true, steerCount: 1, turnCount: turns };

  // 5. Waiting on the lead stops the monitor's clocks; the worker's own silence does not.
  const paused = await getRun(first.id);
  proven.clock = {
    waitingOn: state(paused)?.waitingOn,
    waitingSince: state(paused)?.waitingSince,
    status: paused.status,
  };

  // 6. A drop made by the worker belongs to the run.
  const dropCommand = [process.execPath, ...cliArgv, '--json', 'drop', '--text', 'proof-note']
    .map((part) => `'${part}'`)
    .join(' ');
  const drop = await ask(
    first.id,
    `cd '${root}' && FARMSLOT_HOME='${cliEnv.FARMSLOT_HOME}' TSX_TSCONFIG_PATH='${cliEnv.TSX_TSCONFIG_PATH}' ${dropCommand}`,
  );
  assert.equal(JSON.parse(drop).data?.drop?.runId, first.id, drop);
  const spoofed = await must(['drop', '--text', 'not the worker'], {
    ...asLead,
    FARMSLOT_RUN_ID: first.id,
  });
  assert.equal(spoofed.drop.runId, undefined, 'a claim from outside the run is not recorded');
  proven.drop = { worker: first.id, claimedByLead: null };

  // 7. Review refuses a dirty tree, then reads the committed range and reports to the lead.
  await ask(first.id, 'git checkout -q -b feat/greet && echo "hello there" > app.txt');
  proven.dirtyReview = await refused(
    ['run', 'review', first.id],
    /Uncommitted files:[^"]*app\.txt/,
    asLead,
  );
  await ask(first.id, 'git -c user.name=W -c user.email=w@example.invalid commit -qam "Greet"');
  const reviewStart = Date.now();
  const { review } = await must(
    ['run', 'review', first.id, '--runner', 'claude', '--model', 'sonnet'],
    asLead,
  );
  const reviewed = await until(
    first.id,
    'the review',
    (run) =>
      state(run)?.reviews?.some((entry) => entry.id === review.id && entry.status !== 'running') ??
      false,
    90_000,
  );
  const finished = state(reviewed)!.reviews!.at(-1)!;
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.baseSha, reviewed.worktreeHeadAtDispatch);
  assert.equal(finished.issueCount, 1);
  assert(existsSync(path.join(path.dirname(reviewed.taskFile!), finished.artifactPath!)));
  proven.review = { ...finished, ms: Date.now() - reviewStart };
  proven.reviewMessage = await hears(
    'the findings',
    /1 finding\(s\)\. The worker has not seen them/,
  );
  assert.equal(state(reviewed)?.waitingOn, 'lead');
  assert(!['review', 'human-gate'].includes(reviewed.currentStep ?? ''), reviewed.currentStep);
  const workerInputs = (await readFile(runnerLog, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const worker = reviewed.agentContexts!.find((context) => context.role !== 'review')!;
  assert(
    !workerInputs.some(
      (entry) => entry.conversation === worker.runnerSessionId && /full stop/.test(entry.text),
    ),
    'the worker never receives the findings',
  );

  const browser = { evidence, home: path.join(fixture, 'browser-home'), url, token };
  if (hold) {
    await ask(
      first.id,
      'echo "still editing" >> app.txt; echo new > notes.txt; mkdir -p "$FARMSLOT_TASK_DIR/artifacts"',
    );
    // `touch <evidence>/poke` gives the page one more turn to show without a reload.
    await holdForBrowser({ ...browser, runId: first.id, phase: 'open' }, () =>
      ask(first.id, 'echo live > live-change.txt; echo t > live.test.ts'),
    );
    await ask(first.id, 'git checkout -q app.txt; rm -f notes.txt live-change.txt live.test.ts');
  }

  // 8. Close refuses to lose work and leaves the worker alive, then keeps or discards on request.
  const closed = (result: RunCloseResult) => {
    assert(result.ok);
    return result.close;
  };
  const idle = (slot: string) =>
    poll(
      `${slot} to be free`,
      async () => {
        const { fleet } = await connection.call<{ fleet: { slots: any[] } }>('fleet.status', {});
        const row = fleet.slots.find((entry) => entry.slot === slot);
        return row?.lifecycle === 'ready' && !row.currentRunId ? row : undefined;
      },
      30_000,
    );
  proven.unpushedRefusal = await refused(['run', 'close', first.id], /1 unpushed commit/, asLead);
  await ask(first.id, 'echo draft > draft.txt');
  proven.dirtyRefusal = await refused(
    ['run', 'close', first.id],
    /1 uncommitted file and 1 unpushed commit/,
    asLead,
  );
  assert.equal((await ask(first.id, 'echo alive')).trim(), 'alive');
  const headOf = (slot: string, ref = 'HEAD') => git(repoOf(slot), 'rev-parse', ref);
  const keptSha = headOf('lead-1');
  let began = Date.now();
  const kept = closed(await must(['run', 'close', first.id, '--keep'], asLead));
  const keepMs = Date.now() - began;
  assert.equal(kept.branch, 'feat/greet');
  assert.equal(kept.branchKept, true);
  assert.equal(headOf('lead-1', 'feat/greet'), keptSha);
  const taskDir = path.dirname((await getRun(first.id)).taskFile!);
  await json(path.join(evidence, 'closed-run.json'), await getRun(first.id));
  await cp(taskDir, path.join(evidence, 'closed-task'), { recursive: true });
  assert.match(await readFile(path.join(taskDir, kept.patchPath!), 'utf8'), /\+draft/);
  assert.match(await readFile(path.join(taskDir, kept.finalDiffPath!), 'utf8'), /hello there/);
  await idle('lead-1');
  assert.equal(git(repoOf('lead-1'), 'status', '--porcelain'), '');
  assert.equal(headOf('lead-1'), headOf('lead-1', 'origin/main'));
  const again = closed(await must(['run', 'close', first.id], asLead));
  assert.deepEqual(again, kept, 'a finished close repeats its result');
  assert.equal((await getRun(first.id)).status, 'done');
  proven.keep = { ...kept, ms: keepMs, idempotent: true };
  if (hold) await holdForBrowser({ ...browser, runId: first.id, phase: 'closed' });

  // The second run pushes one commit and leaves one behind; discard never touches the remote.
  const begin = async (slot: string, task: string) => {
    turns = 1;
    return waitsOnLead((await create(slot, task)).id, 1);
  };
  // The last install in this checkout ran on another lockfile; prepare says so and installs nothing.
  await mkdir(path.join(repoOf('lead-2'), '.agent'), { recursive: true });
  await writeFile(path.join(repoOf('lead-2'), '.agent', 'deps.lock-hash'), 'older\n');
  const second = await begin('lead-2', 'Throw this away');
  await json(path.join(evidence, 'second.json'), second);
  const commit = 'git -c user.name=W -c user.email=w@example.invalid commit -qam';
  await ask(
    second.id,
    `git checkout -q -b feat/drop && echo one > app.txt && ${commit} one && git push -q -u origin feat/drop && echo two > app.txt && ${commit} two && echo junk > junk.txt`,
  );
  const pushed = git(remote, 'rev-parse', 'feat/drop');
  const lost = headOf('lead-2');
  assert.notEqual(pushed, lost);
  proven.discardRefusal = await refused(
    ['run', 'close', second.id],
    /1 uncommitted file and 1 unpushed commit/,
    asLead,
  );
  began = Date.now();
  const discarded = closed(await must(['run', 'close', second.id, '--discard'], asLead));
  assert.equal(discarded.discardedSha, lost);
  assert.equal(discarded.branchKept, false);
  assert.equal(git(remote, 'rev-parse', 'feat/drop'), pushed, 'the remote branch is untouched');
  assert.equal(git(repoOf('lead-2'), 'branch', '--list', 'feat/drop'), '');
  assert(!existsSync(path.join(repoOf('lead-2'), 'junk.txt')));
  await idle('lead-2');
  assert.equal(git(repoOf('lead-2'), 'status', '--porcelain'), '');
  assert.equal((await getRun(second.id)).engineState?.interactiveDev?.close?.discardedSha, lost);
  proven.discard = { ...discarded, remoteBranch: pushed, ms: Date.now() - began };

  // A finished worker (`mark complete`) is held for the lead without the project's proof files,
  // still takes messages, and pushed work closes without a flag.
  const third = await begin('lead-3', 'Push it');
  await ask(
    third.id,
    `git checkout -q -b feat/pushed && echo done > app.txt && ${commit} done && git push -q -u origin feat/pushed`,
  );
  const mark = await ask(
    third.id,
    '"$FARMSLOT_TASK_DIR/mark" start && "$FARMSLOT_TASK_DIR/mark" 1; "$FARMSLOT_TASK_DIR/mark" complete --mark-last',
  );
  proven.markComplete = await hears('the ready message', /Ready to review or close/).catch(
    (error: unknown) => {
      throw new Error(`${String(error)}\n${mark}`);
    },
  );
  assert.equal((await ask(third.id, 'echo after-complete')).trim(), 'after-complete');
  // The local remote-tracking ref still names the branch, but the remote no longer has it.
  git(remote, 'branch', '-D', 'feat/pushed');
  proven.deletedRemoteRefusal = await refused(
    ['run', 'close', third.id],
    /Closing would lose 1 unpushed commit\./,
    asLead,
  );
  await ask(third.id, 'git push -q origin feat/pushed');
  const clean = closed(await must(['run', 'close', third.id], asLead));
  assert.equal(clean.branchKept, false);
  assert.equal(clean.discardedSha, undefined);
  assert.equal(git(repoOf('lead-3'), 'branch', '--list', 'feat/pushed'), '');
  assert(git(remote, 'rev-parse', 'feat/pushed'));
  await idle('lead-3');
  proven.cleanClose = clean;

  const closeRun = async (runId: string, ...flags: string[]) =>
    closed(await must(['run', 'close', runId, ...flags], asLead));
  const oddWork = { begin, ask, getRun, close: closeRun };
  proven.stagedOnly = await proveStagedOnlyKeep(oddWork, 'lead-5');
  await idle('lead-5');
  proven.lateWork = await proveLateWorkKept(oddWork, 'lead-5');

  const fourth = await begin('lead-4', 'Survive a crash');
  proven.interruptedClose = await proveInterruptedClose({
    run: fourth,
    repo: repoOf('lead-4'),
    gatewayLog: path.join(evidence, 'gateway.log'),
    parts,
    ask,
    close: (...flags) => cli(['run', 'close', fourth.id, ...flags], asLead),
    restart: () => startIsolatedStack({ ...stackOptions, resume: stack }, parts),
  });

  await json(path.join(evidence, 'result.json'), { pass: true, ...proven });
} catch (error) {
  failure = await proofFailure(error, path.join(evidence, 'gateway.log'), token);
  await json(path.join(evidence, 'failure.json'), { error: String(error), proven });
} finally {
  await cleanup();
  if (cleanupErrors.length > 0)
    failure = new AggregateError(
      [...(failure ? [failure] : []), ...cleanupErrors],
      'Cleanup failed',
    );
}
if (failure) throw failure;
console.log(JSON.stringify(proven, null, 2));
