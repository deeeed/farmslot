// The one place a native worker's process environment is built. The native host starts workers
// with it, and the gateway's launch preflight runs its probes through this file on the same node,
// so a probe resolves Node and the package manager exactly as the worker will (F318).
const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { constants, homedir } = require('node:os');
const { delimiter, join } = require('node:path');
const { stripSecrets } = require('./secret-env.cjs');

// Project-pinned tools win over a runner's own directory (a runner installed under one Node, or
// bundling one) and over machine-global installs such as Homebrew's node, as in tmux worker shells
// (scripts/lib/worker-env-prefix.sh). The native host applies this last, after it puts the runner's
// directory ahead of PATH.
function projectToolsFirst(env) {
  const shims = join(env.ASDF_DATA_DIR ?? join(env.HOME ?? homedir(), '.asdf'), 'shims');
  if (!existsSync(shims)) return env;
  const rest = (env.PATH ?? '').split(delimiter).filter((entry) => entry && entry !== shims);
  return { ...env, PATH: [shims, ...rest].join(delimiter) };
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

// `node native-worker-env.cjs - <command> [args...]` reads the environment JSON from stdin, runs
// the command in it and exits with its status. The JSON may hold credentials, so argv never does.
if (require.main === module) {
  const [source, command, ...args] = process.argv.slice(2);
  if (source !== '-') {
    console.error('native-worker-env: pass "-" and the environment JSON on stdin');
    process.exit(2);
  }
  const result = spawnSync(command, args, {
    env: nativeWorkerProcessEnvironment(JSON.parse(readFileSync(0, 'utf8'))),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(127);
  }
  process.exit(result.status ?? 128 + (constants.signals[result.signal] ?? 0));
}
