// Read-only setup facts of one execution node. Runs on the node as an inline program
// (services/gateway/src/host-services/node-program.ts), so it uses Node builtins only. Secrets and account
// details never leave the node: a credential is reported as the first 8 hex digits of its SHA-256.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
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

/** First candidate that runs; the node install's own helper wins over a global one. */
async function captureHelper(nodeRoot) {
  for (const command of [
    process.env.CAPTURE_HELPER_PATH,
    nodeRoot && path.join(expandHome(nodeRoot), 'node_modules/.bin/capture-helper'),
    path.join(home, '.npm-global/bin/capture-helper'),
    'capture-helper',
  ]) {
    const found = command && (await output(command, ['--version']));
    if (found) return /\d+\.\d+\.\d+[\w.-]*/.exec(/"version"[^\n]*/.exec(found)?.[0] ?? found)?.[0];
  }
  return null;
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
