// Read-only setup facts of one execution node. Runs on the node as an inline program
// (services/gateway/src/host-services/node-program.ts), so it uses Node builtins and, for capture-helper,
// the node install's own resolver. Secrets and account details never leave the node: a credential is
// reported as the first 8 hex digits of its SHA-256.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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

/** A module as the node install resolves it, or null when that install does not have it. */
function resolveInInstall(root, specifier) {
  try {
    return createRequire(path.join(root, 'package.json')).resolve(specifier);
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
      return null;
    throw error;
  }
}

/**
 * The helper the node service runs, picked by the install's own @farmslot/protocol resolver under the
 * service's environment. An install without that resolver: the service's overrides, then PATH.
 */
async function captureHelper(nodeRoot) {
  const resolver =
    nodeRoot &&
    resolveInInstall(expandHome(nodeRoot), '@farmslot/protocol/node/capture-helper-path');
  const named = resolver
    ? (await import(pathToFileURL(resolver).href)).captureHelperPath()
    : process.env.CAPTURE_HELPER_PATH || process.env.SITEED_CAPTURE_HELPER_BIN || 'capture-helper';
  // A bare name runs from the service's PATH; the file it finds there is what the service runs.
  const command = named.includes('/') ? named : (onPath(named) ?? named);
  const found = await output(command, ['--version']);
  if (!found) return { version: null, path: null };
  return {
    version: /\d+\.\d+\.\d+[\w.-]*/.exec(/"version"[^\n]*/.exec(found)?.[0] ?? found)?.[0] ?? null,
    // Where it runs from, for a blind trial's boundary.
    path: path.isAbsolute(command) ? command : null,
  };
}

/**
 * The first executable file named `name` on this process's PATH, as execvp picks it for `output`:
 * relative and empty entries count from its working directory, `home`.
 */
function onPath(name) {
  // Without PATH the system default applies, which this probe does not guess.
  if (process.env.PATH === undefined) return null;
  for (const directory of process.env.PATH.split(path.delimiter)) {
    const file = path.resolve(home, directory, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch (error) {
      // Not there or not executable by this user: execvp moves on to the next entry too.
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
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
  // A fact about the node service itself: asked for on its own, in that service's environment. The
  // other facts never run a helper.
  if (request.captureHelperOnly) {
    const helper = await captureHelper(request.nodeRoot);
    return { captureHelper: helper.version, captureHelperPath: helper.path };
  }
  const [runtimes, litellmFile, modelsJson, tokens, skills, claude] = await Promise.all([
    Promise.all(Object.values(request.nodeBins).map(nodeRuntime)),
    fileFingerprint('.config', 'litellm', 'api-key'),
    fileFingerprint('.pi', 'agent', 'models.json'),
    githubTokens(),
    skillsCheckout(request.skillsDir),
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
    claudeLoggedIn: claude,
  };
}
