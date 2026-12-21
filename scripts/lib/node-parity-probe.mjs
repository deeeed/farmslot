// Read-only setup facts of one execution node. Runs on the node as an inline program
// (services/gateway/src/host-services/node-program.ts), so it uses Node builtins only. Secrets and account
// details never leave the node: a credential is reported as the first 8 hex digits of its SHA-256.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();
const expandHome = (value) =>
  value === '~' || value.startsWith('~/') ? path.join(home, value.slice(1)) : value;

/** An absent file is an answer; any other read failure fails the probe. */
const absent = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};

const fingerprint = (value) =>
  value?.trim() ? createHash('sha256').update(value.trim()).digest('hex').slice(0, 8) : null;

const fileFingerprint = async (...parts) =>
  fingerprint(await readFile(path.join(home, ...parts), 'utf8').catch(absent));

/** Trimmed stdout, or null when the command is missing or fails. Its stderr is never reported. */
const output = (command, args) =>
  new Promise((resolve) => {
    const child = execFile(command, args, { cwd: home, timeout: 10_000 }, (error, stdout) =>
      resolve(error ? null : stdout.trim()),
    );
    child.stdin?.end();
  });

async function nodeRuntime(configured) {
  const target = expandHome(configured);
  const bin = path.basename(target) === 'node' ? path.dirname(target) : target;
  const shim = await realpath(path.join(bin, 'yarn')).catch(absent);
  return {
    bin,
    version: await output(path.join(bin, 'node'), ['--version']),
    yarnShim: shim?.includes(`${path.sep}corepack${path.sep}`) ?? false,
  };
}

async function skillsCheckout(configured) {
  if (!configured) return null;
  const dir = expandHome(configured);
  const git = (...args) => output('git', ['--no-optional-locks', '-C', dir, ...args]);
  const [sha, status] = await Promise.all([git('rev-parse', 'HEAD'), git('status', '--porcelain')]);
  return sha ? { sha, dirty: status !== '' } : null;
}

async function githubTokens() {
  const store = path.join(home, '.config', 'key-rotation');
  const names = (await readdir(store).catch(absent)) ?? [];
  const tokens = names.filter((name) => /^GITHUB_TOKEN_[A-Z0-9_]+$/.test(name));
  return Object.fromEntries(
    await Promise.all(
      tokens.map(async (name) => [name, await fileFingerprint('.config', 'key-rotation', name)]),
    ),
  );
}

/** Not there, or not runnable: the node service would pass over it too. */
const executable = (file) =>
  access(file, constants.X_OK).then(
    () => true,
    (error) => {
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
      throw error;
    },
  );

const helperVersion = async (command) => {
  const found = await output(command, ['--version']);
  return found
    ? (/\d+\.\d+\.\d+[\w.-]*/.exec(/"version"[^\n]*/.exec(found)?.[0] ?? found)?.[0] ?? null)
    : null;
};

/**
 * The helper the node service runs, picked in the order of @farmslot/protocol/node/capture-helper-path:
 * the service's overrides, then the node install's own native binaries, then a global install. The
 * first one present wins even when it fails to run, as it does for the service.
 */
async function captureHelper(nodeRoot) {
  const root = nodeRoot && expandHome(nodeRoot);
  const installs = root
    ? ['packages', 'node_modules/@farmslot', 'node_modules/@siteed'].map((dir) =>
        path.join(root, dir, 'capture-helper/native/capture-helper'),
      )
    : [];
  const global = ['@farmslot', '@siteed'].map((scope) =>
    path.join(home, '.npm-global/lib/node_modules', scope, 'capture-helper/native/capture-helper'),
  );
  const env = [process.env.CAPTURE_HELPER_PATH, process.env.SITEED_CAPTURE_HELPER_BIN];
  for (const file of [...env, ...installs, ...global])
    if (file && (await executable(file))) return helperVersion(file);
  return helperVersion('capture-helper');
}

async function claudeAuth() {
  for (const command of ['claude', path.join(home, '.npm-global/bin/claude')]) {
    const found = await output(command, ['auth', 'status', '--json']);
    if (found) return JSON.parse(found).loggedIn === true;
  }
  return false;
}

export async function main(request) {
  const [runtimes, litellmFile, modelsJson, tokens, skills, helper, claude] = await Promise.all([
    Promise.all(Object.values(request.nodeBins).map(nodeRuntime)),
    fileFingerprint('.config', 'litellm', 'api-key'),
    fileFingerprint('.pi', 'agent', 'models.json'),
    githubTokens(),
    skillsCheckout(request.skillsDir),
    captureHelper(request.nodeRoot),
    claudeAuth(),
  ]);
  return {
    runtimes: Object.fromEntries(
      Object.keys(request.nodeBins).map((name, index) => [name, runtimes[index]]),
    ),
    litellmKey: litellmFile ?? fingerprint(process.env.LITELLM_API_KEY),
    modelsJson,
    tokens,
    skills,
    captureHelper: helper ?? null,
    claudeLoggedIn: claude,
  };
}
