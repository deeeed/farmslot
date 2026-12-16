// Gateway and installer secrets that no worker, review terminal, or review helper process receives.
// The one list every agent-runtime launcher strips, so a new secret cannot reach only some of them.
// review-terminal.cjs keeps an inline copy: the gateway runs that code against a retained task's
// frozen runtime, which may predate this file. review-terminal-env.test.ts proves the two match.
const STRIPPED_SECRET_KEYS = Object.freeze([
  'CLAUDECODE',
  'FARMSLOT_NODE_TOKEN',
  'FARMSLOT_GATEWAY_TOKEN',
  'FARMSLOT_GATEWAY_PASSWORD',
  'METAMASK_FARM_SRP',
  'METAMASK_FARM_INFURA_PROJECT_ID',
]);

/** Delete every stripped secret from `env` in place and return it. */
function stripSecrets(env) {
  for (const key of STRIPPED_SECRET_KEYS) delete env[key];
  return env;
}

module.exports = { STRIPPED_SECRET_KEYS, stripSecrets };
