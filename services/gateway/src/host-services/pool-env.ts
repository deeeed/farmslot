import { existsSync } from 'node:fs';
import os from 'node:os';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { readPoolFiles } from '@farmslot/protocol/node/slot-by-repo';
import { localPoolEnv, type RawPoolJson } from '@farmslot/slot-config';

/** The gateway's pool files (`readPoolFiles` caches them per stat); none before the pool dir exists. */
export function readGatewayPools(): RawPoolJson[] {
  const directory = currentFarmPaths('gateway').pool;
  if (!existsSync(directory)) return [];
  return readPoolFiles<RawPoolJson>(directory).map(({ pool }) => pool);
}

/**
 * Sources that resolve on the gateway host read only gateway-host pools'
 * `pool.env`. A key those pools disagree on is left out, and an explicit
 * process env value always wins.
 */
export interface SupportEnvSource {
  readPools: () => RawPoolJson[];
  env: () => NodeJS.ProcessEnv;
}

export function supportEnv(deps: SupportEnvSource): NodeJS.ProcessEnv {
  return {
    ...localPoolEnv(deps.readPools(), os.hostname()),
    ...deps.env(),
  };
}
