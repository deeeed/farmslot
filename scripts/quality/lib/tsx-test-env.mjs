// A worker shell inherits the operator's farm paths, so a hand-run suite would
// read and write the live farm home, pool and projects (29 false failures in
// MANUAL-000224). Test files start without them, as in CI; a test that needs
// the caller's farm opts in with FARMSLOT_TEST_INHERIT_FARM_ENV=1.
export const OPERATOR_FARM_ENV = [
  'FARMSLOT_HOME',
  'FARMSLOT_POOL_DIR',
  'FARMSLOT_PROJECTS_DIR',
  'FARMSLOT_DEMO_POOL',
  'FARMSLOT_RUN_ARCHIVE_ROOT',
];
export const INHERIT_FARM_ENV = 'FARMSLOT_TEST_INHERIT_FARM_ENV';

// What else a worker or operator shell carries that changes a suite's outcome: its live gateway
// and node credentials, the farm's Co-Pilot settings, and polling forced on every file watcher.
// No test reads the caller's value, so no opt-in keeps them.
const WORKER_SHELL_ENV =
  /^(?:FARMSLOT_(?:NODE_TOKEN|GATEWAY_TOKEN|GATEWAY_PASSWORD|COPILOT_\w+)|CHOKIDAR_(?:USEPOLLING|INTERVAL))$/;

/** `env` without what the worker or operator shell that started the tests added to it. */
export function withoutCallerEnv(env) {
  const dropFarm = env[INHERIT_FARM_ENV] !== '1';
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !WORKER_SHELL_ENV.test(key) && !(dropFarm && OPERATOR_FARM_ENV.includes(key)),
    ),
  );
}
