import { existsSync } from 'node:fs';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { readPoolFiles } from '@farmslot/protocol/node/slot-by-repo';
import { localPoolEnv, type RawPoolJson } from '@farmslot/slot-config';

import { isLocal } from '../core/locality.js';

/** Cached per file stat; a farm with no pool directory yet has no pool env. */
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
    ...localPoolEnv(deps.readPools(), (pool) => isLocal(pool.host, pool.machine)),
    ...deps.env(),
  };
}
