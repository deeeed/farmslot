// The one place a native worker's process environment is built. The native host starts workers
// with it, and the gateway's launch preflight runs its probes through this file on the same node,
// so a probe resolves Node and the package manager exactly as the worker will (F318).
const { spawnSync } = require('node:child_process');
const { accessSync, constants: fsConstants, existsSync, readdirSync } = require('node:fs');
const { constants, homedir } = require('node:os');
const { delimiter, dirname, join } = require('node:path');
const { stripSecrets } = require('./secret-env.cjs');

// The directory of the harness this machine pins, so a bare `mm-harness` is MM_HARNESS_BIN and not a
// global install. Not one that holds anything else, which could replace the project's own tools.
// Terminal launches do the same in services/gateway/src/core/project-env.ts.
function pinnedHarnessDirectory(env) {
  const harness = env.MM_HARNESS_BIN;
  if (!harness) return [];
  const directory = dirname(harness);
  try {
    accessSync(harness, fsConstants.X_OK);
    const entries = readdirSync(directory).filter((name) => !name.startsWith('.'));
    return entries.join() === 'mm-harness' ? [directory] : [];
  } catch (error) {
    // Not installed or not executable here: the worker resolves its own, as without the setting.
    if (['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) return [];
    throw error;
  }
}

// Project-pinned tools win over a runner's own directory (a runner installed under one Node, or
// bundling one) and over machine-global installs such as Homebrew's node, as in tmux worker shells
// (scripts/lib/worker-env-prefix.sh). The native host applies this last, after it puts the runner's
// directory ahead of PATH.
function projectToolsFirst(env) {
  const shims = join(env.ASDF_DATA_DIR ?? join(env.HOME ?? homedir(), '.asdf'), 'shims');
  const first = [...pinnedHarnessDirectory(env), ...(existsSync(shims) ? [shims] : [])];
  if (first.length === 0) return env;
  const rest = (env.PATH ?? '').split(delimiter).filter((entry) => entry && !first.includes(entry));
  return { ...env, PATH: [...first, ...rest].join(delimiter) };
}

/** The host's environment without the launch's unset names, plus its set values. */
function nativeWorkerProcessEnvironment(environment, base = process.env) {
  const unset = new Set(environment.unset);
  // Object.fromEntries treats names as data, including names matching Object.prototype keys.
  const env = Object.fromEntries([
    ...Object.entries(base).filter(([key]) => !unset.has(key)),
    ...Object.entries(environment.set),
  ]);
  env.DISABLE_OMC = '1';
  env.DISABLE_OMX = '1';
  // Workers do not need control-plane or installer credentials, including configured overrides.
  stripSecrets(env);
  // A profile may move HOME (Cursor's does). Keep the asdf root this worker resolves its tools from,
  // so its shims stay first and still find their installs under the profile's HOME.
  if (!env.ASDF_DATA_DIR) {
    const root = join(env.HOME ?? homedir(), '.asdf');
    if (existsSync(join(root, 'shims'))) env.ASDF_DATA_DIR = root;
  }
  return projectToolsFirst(env);
}

module.exports = { nativeWorkerProcessEnvironment, projectToolsFirst };

// `node native-worker-env.cjs <environment-json> <command> [args...]` runs the command in that
// environment and exits with its status.
if (require.main === module) {
  const [environment, command, ...args] = process.argv.slice(2);
  const result = spawnSync(command, args, {
    env: nativeWorkerProcessEnvironment(JSON.parse(environment)),
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(127);
  }
  process.exit(result.status ?? 128 + (constants.signals[result.signal] ?? 0));
}
