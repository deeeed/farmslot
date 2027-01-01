// Detached from the gateway so a dev watcher restart cannot interrupt Git.
import { execFile } from 'node:child_process';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { buildNodeOptions } from './lib/node-heap-options.mjs';
import { shSingleQuote } from './lib/shell-quote.mjs';

const exec = promisify(execFile);
const STEP_TIMEOUT_MS = 20 * 60_000;
const SERVICES = ['@farmslot/gateway', '@farmslot/node'];

/**
 * The install for what an update builds. A host that only runs the gateway leaves out Companion's
 * React Native tree, which is most of the download and needs several GB of memory to link.
 */
export async function installArguments(root) {
  const state = await readFile(resolve(root, 'node_modules/.yarn-state.yml'), 'utf8').catch(
    (error) => {
      if (error.code === 'ENOENT') return ''; // Nothing is installed yet.
      throw error;
    },
  );
  return state.includes('"@farmslot/mobile@workspace:')
    ? ['install', '--immutable']
    : ['workspaces', 'focus', ...SERVICES, '@farmslot/cli', '@farmslot/command-center-ui'];
}

/** Runs one install or build step; a failure carries the end of the step's own output. */
async function step(root, command, args) {
  try {
    await exec(command, args, {
      cwd: root,
      timeout: STEP_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      // Node sizes its heap to the host; on a small one that is too little for tsc and Vite.
      env: { ...process.env, CI: '1', NODE_OPTIONS: buildNodeOptions(process.env) },
    });
  } catch (error) {
    const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`.trim();
    throw new Error(output.split('\n').slice(-6).join('\n').slice(-800) || error.message, {
      cause: error,
    });
  }
}

/** Brings node_modules and the compiled gateway and UI in line with the checked-out commit. */
async function buildCheckout(root, { install, progress }) {
  if (install) {
    await progress('Installing dependencies…');
    await step(root, 'yarn', await installArguments(root));
  }
  await progress('Building the gateway…');
  await step(root, process.execPath, ['scripts/build-dist-atomic.mjs', root, ...SERVICES]);
  await progress('Building Command Center…');
  await step(root, process.execPath, ['scripts/build-ui-atomic.mjs', root]);
}

/** The pid `supervisor` runs now, which may be newer than the gateway that started this worker. */
async function supervisedPid([kind, target, ...scope]) {
  const [command, args, pattern] =
    kind === 'launchd'
      ? ['launchctl', ['print', target], /^\s*pid = (\d+)/m]
      : ['systemctl', [...scope, 'show', '--property=MainPID', target], /^MainPID=(\d+)/m];
  const { stdout } = await exec(command, args, { timeout: 8000 });
  return Number(pattern.exec(stdout)?.[1] ?? 0);
}

/**
 * Puts the checkout back on `previous` after an update that moved it to `target` but did not
 * finish building. Refuses when anyone else has switched or moved the branch since.
 */
export async function restoreCheckout(root, { branch, previous, target }) {
  const git = async (...args) =>
    (await exec('git', args, { cwd: root, timeout: 30_000 })).stdout.trim();
  const current = await git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => 'detached');
  if (current !== branch || (await git('rev-parse', 'HEAD')) !== target)
    throw new Error('The checkout changed during the update, so it was left as it is.');
  await git('reset', '--keep', previous);
}

/**
 * `deploy` belongs to a compiled gateway whose supervisor starts it again after it exits:
 * `build` brings the checkout's output up to date, `restart` asks the running process to drain and
 * exit, and returns false when none runs, as the next one starts on the new build anyway.
 * Without it the update stops after the fast-forward.
 */
export async function updateCheckout(root, recordPath, deploy = null) {
  const operation = JSON.parse(await readFile(recordPath, 'utf8'));
  const git = async (...args) =>
    (
      await exec('git', args, {
        cwd: root,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
    ).stdout.trim();
  const save = async (change) => {
    Object.assign(operation, change, { updatedAt: new Date().toISOString() });
    await writeFile(`${recordPath}.tmp`, JSON.stringify(operation), { mode: 0o600 });
    await rename(`${recordPath}.tmp`, recordPath);
  };
  try {
    await save({
      phase: 'running',
      pid: process.pid,
      message: 'Checking the checkout and remote…',
    });
    const branch = (await git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).replace(
      /^origin\//,
      '',
    );
    const checkLocal = async () => {
      if ((await git('symbolic-ref', '--quiet', '--short', 'HEAD')) !== branch)
        throw new Error(`Switch the checkout to ${branch} before updating.`);
      if (await git('status', '--porcelain', '--untracked-files=normal'))
        throw new Error(
          'The checkout has local changes. Commit or move them before updating. Nothing was changed.',
        );
      if (!(await git('rev-parse', 'HEAD')).startsWith(operation.localSha))
        throw new Error(
          'The local commit changed. Refresh and review the new update before retrying.',
        );
    };
    await checkLocal();
    // Do not overwrite FETCH_HEAD while the operator is fetching or pulling.
    await git('fetch', '--no-write-fetch-head', 'origin', branch);
    const target = await git('rev-parse', `origin/${branch}`);
    if (!target.startsWith(operation.targetSha))
      throw new Error('A newer remote commit is available. Refresh and review it before updating.');
    await git('merge-base', '--is-ancestor', 'HEAD', target);
    const files = (await git('diff', '--name-only', 'HEAD', target)).split('\n');
    let dependenciesChanged = files.some(
      (file) => /(^|\/)(yarn\.lock|\.yarnrc\.yml)$/.test(file) || file.startsWith('.yarn/'),
    );
    for (const file of files.filter((name) => /(^|\/)package\.json$/.test(name))) {
      const manifests = await Promise.all(
        ['HEAD', target].map(async (ref) => {
          try {
            return JSON.parse(await git('show', `${ref}:${file}`));
          } catch {
            return null;
          } // Added/deleted manifests require dependency installation.
        }),
      );
      const keys = [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
        'resolutions',
        'workspaces',
        'packageManager',
      ];
      if (
        manifests.some((value) => !value) ||
        keys.some(
          (key) => JSON.stringify(manifests[0]?.[key]) !== JSON.stringify(manifests[1]?.[key]),
        )
      )
        dependenciesChanged = true;
    }
    if (dependenciesChanged && !deploy)
      throw new Error(
        `This update changes dependencies. Nothing was changed. Run in a terminal: cd ${shSingleQuote(root)} && git merge --ff-only --no-overwrite-ignore ${target.slice(0, 12)} && yarn install --immutable`,
      );
    await save({
      message: 'Applying the fast-forward update…',
      desktopRebuildRequired: files.some((file) =>
        /^apps\/command-center-desktop\/(src\/|settings\/|build\/|package\.json$)/.test(file),
      ),
      gatewayRestartRequired:
        !deploy &&
        files.some(
          (file) =>
            /^(services\/gateway|packages)\//.test(file) &&
            /\.(?:[cm]?js|ts|json)$/.test(file) &&
            !/\.test\.[cm]?[jt]s$/.test(file),
        ),
    });
    await checkLocal();
    const previous = await git('rev-parse', 'HEAD');
    // If this worker dies from here on, the gateway uses `restore` to put the checkout back.
    const restore = { branch, previous, target };
    if (deploy) await save({ restore });
    await git('merge', '--ff-only', '--no-overwrite-ignore', target);
    if ((await git('rev-parse', 'HEAD')) !== target)
      throw new Error('The checkout did not reach the expected commit. Check it in a terminal.');
    if (deploy) {
      const progress = (message) => save({ message });
      try {
        await deploy.build(root, { install: dependenciesChanged, progress });
      } catch (error) {
        // The running gateway still has its old code. Go back to the commit it was built from, so
        // the checkout matches it, the error stays visible and the update can be tried again.
        await progress('The build failed. Restoring the previous commit…');
        await restoreCheckout(root, restore);
        await save({ restore: undefined });
        const restored = await deploy.build(root, { install: dependenciesChanged, progress }).then(
          () => 'The previous version is restored and still running.',
          (failure) => `Rebuilding the previous version also failed: ${failure.message}`,
        );
        throw new Error(
          `Could not build ${target.slice(0, 8)}. ${restored}\n${error instanceof Error ? error.message : error}`,
          { cause: error },
        );
      }
      if ((await git('rev-parse', 'HEAD')) !== target)
        throw new Error('The checkout changed during the update. The gateway was not restarted.');
    }
    await save({
      phase: 'complete',
      message: deploy
        ? `Built ${target.slice(0, 8)}. Restarting once running steps finish…`
        : `Checkout updated to ${target.slice(0, 8)}.`,
      targetSha: target,
      restore: undefined,
    });
    // Still locked: the gateway opens its drain, which refuses other updates, before the release.
    if (deploy) {
      try {
        if (!(await deploy.restart()))
          await save({
            message: `Gateway and Command Center updated to ${operation.targetSha.slice(0, 8)}.`,
          });
      } catch (error) {
        await save({
          gatewayRestartRequired: true,
          message: `${operation.message} Could not restart the gateway: ${error.message}`,
        });
      }
    }
  } catch (error) {
    await save({ phase: 'error', message: error instanceof Error ? error.message : String(error) });
  } finally {
    await rm(`${recordPath}.lock`, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , root, recordPath, ...supervisor] = process.argv;
  await updateCheckout(
    root,
    recordPath,
    supervisor.length
      ? {
          build: buildCheckout,
          restart: async () => {
            const pid = await supervisedPid(supervisor);
            // The gateway drains on SIGUSR2; one too old to know it ends here and is started again.
            if (pid > 0) process.kill(pid, 'SIGUSR2');
            return pid > 0;
          },
        }
      : null,
  );
}
