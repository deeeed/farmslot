// The demo farm behind the docs captures: a private gateway with its own state, home and machine
// name, playing the script in story.mjs. It never reads or touches the operator's farm.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/docs/scripts/demo/stack.mjs web phone steer fleet
// Each name is a capture module in this folder. DEMO_HOLD=<file> keeps the farm up instead, and
// runs the module names written to that file until it reads `stop`.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { installRunners } from './runners.mjs';
import { COPILOT, DROPS, LANES, MACHINE, PROJECT } from './story.mjs';

const host = fileURLToPath(new URL('host.mjs', import.meta.url));
// No account folder or key of the operator's reaches the demo, whatever the shell exports.
for (const name of Object.keys(process.env))
  if (/^(CODEX|CLAUDE|CURSOR|GROK|XAI|GEMINI|GOOGLE|OPENCODE|PI|ANTHROPIC|OPENAI|XDG)/.test(name))
    delete process.env[name];
process.env.DEMO_MACHINE = MACHINE;
process.env.NODE_OPTIONS = `--import=${host}`;
await import('./host.mjs');
// A short, neutral path: chats show the folder they work in.
const dev = '/Users/Shared/dev';
mkdirSync(dev); // Fails if it exists, so only the run that made it removes it.
process.once('exit', () => rmSync(dev, { recursive: true, force: true }));
const interrupted = () => process.exit(1);
process.once('SIGINT', interrupted); // Until runProof stops the whole farm on Ctrl-C.

const { env, base, fixture, log, runProof, source, temporary, tmux, until, url } =
  await import('../../../command-center/scripts/lib/sessions-proof-stack.mjs');
const at = (...parts) => path.join(temporary, ...parts);

const farm = path.join(dev, 'farm');
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(farm, marker)), { recursive: true });
  writeFileSync(path.join(farm, marker), marker.endsWith('.json') ? '{}' : '');
}
mkdirSync(path.join(farm, 'projects', PROJECT), { recursive: true });
writeFileSync(
  path.join(farm, 'projects', PROJECT, 'project.json'),
  JSON.stringify({
    name: PROJECT,
    default_branch: 'main',
    repo_url: `https://github.com/acme/${PROJECT}`,
  }),
);
// A home of its own, so no signed-in account is ever read.
const HOME = at('user');
mkdirSync(HOME);
Object.assign(base, { HOME });
Object.assign(env, {
  HOME,
  FARMSLOT_ROOT: farm,
  FARMSLOT_PROJECTS_DIR: path.join(farm, 'projects'),
  FARMSLOT_ROADMAP_DIR: at('roadmap'),
  FARMSLOT_WORK_GRAPH_DIR: path.join(farm, '.work-graphs'),
  FARMSLOT_BACKLOG_FILE: path.join(farm, '.backlog.json'),
  FARMSLOT_BACKLOG_SPEC_DIR: at('specs'),
  FARMSLOT_DISPATCH_QUEUE_FILE: at('queue.json'),
  XDG_STATE_HOME: at('state'),
});
delete env.OBSERVABLE_WORK_ROOT;
const pace = installRunners(fixture.cwd);

function gitInit(cwd, branch) {
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=You',
        '-c',
        'user.email=you@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, stdio: 'pipe', env: base },
    );
  git('init', '-q', '-b', branch);
  git('add', '.');
  git('commit', '-q', '-m', 'Start');
}

function checkout(name) {
  const cwd = path.join(dev, name);
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(cwd, 'README.md'), '# AudioLab\n');
  gitInit(cwd, name === PROJECT ? 'main' : 'speaker-colors');
  return cwd;
}

// Co-Pilot reads the branch of the farm it runs in; the farm's own state is no change of a chat's.
writeFileSync(path.join(farm, '.gitignore'), '/.*\n/copilot/\n');
gitInit(farm, 'main');

/** One lane's Observable Work, written by the real CLI from inside its chat. */
async function writeWork(session, { title, steps, done }) {
  const cli = path.join(source, 'packages/cli/bin/farmslot.mjs');
  const root = at('state', 'observable-work', 'v1', 'sessions', session.id);
  const farmslot = async (...args) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', fileURLToPath(import.meta.resolve('tsx')), cli, '--url', url, '--json', ...args],
      { cwd: session.cwd, env: { ...env, OBSERVABLE_WORK_ROOT: root } },
    );
    return JSON.parse(stdout).data.snapshot;
  };
  let unit = await farmslot(
    ...['work', 'init', '--title', title],
    ...steps.flatMap((step) => ['--step', step]),
  );
  const write = async (verb, ...args) => {
    unit = await farmslot('work', verb, unit.id, '--if-seq', String(unit.seq), ...args);
  };
  for (const [index] of steps.entries()) {
    if (index > done) break;
    const status = index < done ? 'done' : 'in_progress';
    await write('step', '--step', String(index + 1), '--status', status);
  }
  if (done === steps.length) await write('put', '--state', 'done');
}

async function pushDrops(call) {
  for (const { body, contentType, ...drop } of DROPS) {
    const page = body?.replace(/{{(.+?)}}/g, (_, name) => {
      const image = readFileSync(new URL(`assets/${name}`, import.meta.url)).toString('base64');
      return `data:image/png;base64,${image}`;
    });
    const contentBase64 = Buffer.from(page ?? '').toString('base64');
    await call(
      'drop.push',
      body ? { ...drop, kind: 'artifact', artifact: { contentBase64, contentType } } : drop,
    );
  }
}

async function playLanes({ call, create }) {
  await pushDrops(call);
  const quota = call('providerAccounts.snapshot', { forceRefresh: true });
  tmux('kill-session', '-t', 'wb-metro'); // The proof stack's own shell is not part of the story.
  const sessions = {};
  const target = ({ id }) => ({ sessionId: id, executionNodeId: 'local' });
  const send = (session, text) =>
    call('native.session.send', { ...target(session), commandId: crypto.randomUUID(), text });
  const state = async ({ id }) =>
    (await call('native.session.list', {})).sessions.find((entry) => entry.id === id)?.state;
  for (const [id, lane] of Object.entries(LANES)) {
    const params = {
      name: lane.name,
      runner: lane.runner,
      cwd: checkout(id === 'lead' ? PROJECT : `${PROJECT}-${lane.folder ?? id}`),
      ...(lane.parent
        ? { hierarchy: { parentSessionId: sessions[lane.parent].id, laneLabel: lane.name } }
        : {}),
    };
    ({ session: sessions[id] } = await until(() => create(params), lane.name, 90_000));
  }
  await Promise.all(
    Object.entries(LANES).map(async ([id, { turns, work }]) => {
      const session = sessions[id];
      if (work) await writeWork(session, work);
      for (const { ask, steps } of turns) {
        await send(session, ask);
        const waits = steps.some((step) => step.hold || step.approve);
        const settled = waits ? /running|waiting/ : /idle/;
        await until(async () => settled.test(await state(session)), `${id} settled`, 60_000);
      }
    }),
  );
  const { nativeSession } = await call('copilot.start', { runner: 'claude' });
  sessions.copilot = nativeSession;
  const idle = async () => (await state(nativeSession)) === 'idle';
  await until(idle, 'Co-Pilot ready', 60_000);
  await send(nativeSession, COPILOT[1].ask);
  await until(idle, 'Co-Pilot answered', 60_000);
  await quota;
  return { sessions, send, state, target };
}

const hold = process.env.DEMO_HOLD;
async function capture(ctx) {
  const lanes = await playLanes(ctx);
  log('lanes ready');
  const run = async (name) => {
    const module = await import(`./${name}.mjs?at=${Date.now()}`);
    await module.capture({ ...ctx, ...lanes, pace, until, log, url });
  };
  const names = process.argv.slice(2);
  if (hold) writeFileSync(hold, names.join(' '));
  else for (const name of names) await run(name);
  while (hold) {
    const names = readFileSync(hold, 'utf8').trim();
    if (names === 'stop') break;
    if (names) {
      writeFileSync(hold, '');
      for (const name of names.split(/\s+/))
        await run(name).then(
          () => log('done', name),
          (error) => log('failed', `${name}: ${error.stack}`),
        );
    }
    await delay(200);
  }
  return {};
}

process.off('SIGINT', interrupted);
await runProof(fileURLToPath(new URL('seed.mts', import.meta.url)), 'return {}', capture, {
  built: true,
});
