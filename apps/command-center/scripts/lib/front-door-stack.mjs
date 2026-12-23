// What the front door proof stands on: its own projects, ideas and Jira, runners that cannot spend,
// and a chat with Observable Work.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { BLUR } from './close-key-stacks.mjs';
import { env, fixture, open, source, temporary, until, url } from './sessions-proof-stack.mjs';

// Ideas, specs and projects of this proof stay out of the checkout.
export const at = (...parts) => path.join(temporary, ...parts);
Object.assign(env, {
  XDG_STATE_HOME: at('state'),
  FARMSLOT_PROJECTS_DIR: at('projects'),
  FARMSLOT_ROADMAP_DIR: at('roadmap'),
  FARMSLOT_BACKLOG_FILE: at('backlog.json'),
  FARMSLOT_BACKLOG_SPEC_DIR: at('specs'),
  FARMSLOT_DISPATCH_QUEUE_FILE: at('queue.json'),
  JIRA_EMAIL: 'proof@example.org',
  JIRA_API_TOKEN: 'proof',
});
delete env.OBSERVABLE_WORK_ROOT;

// `fixture.cwd` leads the PATH. A chat in this checkout runs the fixture elsewhere: it writes its
// record of each turn to its working folder.
const command = (name, body) =>
  writeFileSync(path.join(fixture.cwd, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
for (const runner of [
  'claude',
  'claude-agent-acp',
  'cursor-agent',
  'agent',
  'agy',
  'gemini',
  'grok',
])
  command(runner, 'echo "the proof starts no real runner" >&2; exit 64');
for (const runner of ['opencode', 'pi']) command(runner, 'exit 64');
mkdirSync(at('checkout-chats'));
renameSync(path.join(fixture.cwd, 'codex'), path.join(fixture.cwd, 'codex-fixture'));
command(
  'codex',
  `case "$PWD/" in "${source}"*) cd "${at('checkout-chats')}";; esac\nexec "${fixture.cwd}/codex-fixture" "$@"`,
);

/** The project's Jira: every key it is asked for is a ticket. */
const jira = createServer((request, response) => {
  const key = /\/issue\/([A-Z]+-\d+)/.exec(request.url)?.[1];
  const fields = { summary: `Ticket ${key}`, description: 'Proof', issuetype: { name: 'Task' } };
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ key, fields, comments: [] }));
});
await new Promise((resolve) => jira.listen(0, '127.0.0.1', resolve));
jira.unref();
mkdirSync(at('projects/proof-app'), { recursive: true });
writeFileSync(
  at('projects/proof-app/project.json'),
  JSON.stringify({
    name: 'proof-app',
    default_branch: 'main',
    repo_url: 'https://github.com/acme/wallet',
    jira: { project: 'CONF', base_url: `http://127.0.0.1:${jira.address().port}` },
  }),
);

/** A chat in its own repository with a unit of Observable Work, as the real CLI writes it. */
export async function workChat(create) {
  const repo = at('lane');
  mkdirSync(repo);
  const config = ['user.name=p', 'user.email=p@example.org', 'commit.gpgsign=false'];
  const git = (...args) =>
    execFileSync('git', [...config.flatMap((entry) => ['-c', entry]), ...args], {
      cwd: repo,
      stdio: 'pipe',
    });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const { session } = await until(
    () => create({ name: 'door-beta', cwd: repo }),
    'work chat',
    90_000,
  );
  // After the chat: a unit older than its session is not shown there.
  const cli = path.join(source, 'packages/cli/bin/farmslot.mjs');
  await promisify(execFile)(
    process.execPath,
    [
      ...['--import', fileURLToPath(import.meta.resolve('tsx')), cli, '--url', url, '--json'],
      ...['work', 'init', '--title', 'Front door', '--step', 'Build', '--step', 'Prove'],
    ],
    {
      cwd: repo,
      env: {
        ...env,
        OBSERVABLE_WORK_ROOT: at(path.join('state/observable-work/v1/sessions', session.id)),
      },
    },
  );
}

/** Opens a page and waits until it has the fleet: a key pressed before that does nothing. */
export async function visit(ctx, route) {
  await open(ctx, route);
  await ctx.drive.reach((s) => /[1-9]\d* ready/.test(s.pill), `${route} ready`, 60_000);
  // Saved data shows first. Connecting then mounts the app again, which drops anything opened before.
  await until(
    () => ctx.page.evaluate("document.querySelector('farm-app')?.connection==='connected'"),
    `${route} connected`,
  );
  await ctx.page.evaluate(BLUR);
}
