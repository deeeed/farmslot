// What this host must keep out of any text it exports (ADR-039 Amendment 10, ADR-082).
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sinkCredentialSecrets } from '@farmslot/credential-store';
import { FARM_AUTOMATION_DIRECTORY } from '@farmslot/protocol/node/farm-paths';

import { loadProfiles } from '../gateway-profiles.js';

import type { ScrubInputs } from './scrub.js';
import { jsonFiles, optionalText, readJson } from './store-files.js';

/**
 * Secret values, users and machines the scrubber removes, read from the gateway host: the
 * provider environment (`<home>/providers.env`), the node token (`<home>/node.secret`, or the
 * farm automation secrets the dev gateway uses), the LiteLLM key, and secret-named variables in
 * the exporting shell.
 */
export async function traceScrubInputs(
  stores: { home: string; pool: string; profiles: string },
  userHome = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ScrubInputs> {
  const secretName = /(?:TOKEN|KEY|SECRET|PASSWORD|DSN)$/;
  const secretValues = Object.entries(env)
    .filter(([name, value]) => secretName.test(name) && value && value.length >= 8)
    .map(([, value]) => value!);
  // Secret-named values of the private provider environment file (base URLs and model ids are
  // left alone, so labels keep them).
  const providers = await optionalText(path.join(stores.home, 'providers.env'));
  for (const line of providers?.split('\n') ?? []) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*["']?([^"'\n]+?)["']?\s*$/.exec(line);
    if (match && secretName.test(match[1]!) && match[2]!.length >= 8) secretValues.push(match[2]!);
  }
  // Gateway tokens: the gateway stores only their hashes, so the raw tokens come from the client
  // profiles on this host (the node role's config), read and validated as the CLI reads them.
  for (const profile of Object.values(loadProfiles(stores.profiles).gateways)) {
    if (profile.secret && profile.secret.length >= 8) secretValues.push(profile.secret);
  }
  // What this host sends evidence sinks, exported or stored (ADR-082).
  const sinkSecrets = sinkCredentialSecrets(env, path.dirname(stores.profiles));
  secretValues.push(...sinkSecrets.filter((value) => value.length >= 8));
  const automationDir = path.join(userHome, FARM_AUTOMATION_DIRECTORY);
  const automation = existsSync(automationDir)
    ? (await readdir(automationDir))
        .filter((name) => name.endsWith('.secret'))
        .map((name) => path.join(automationDir, name))
    : [];
  for (const file of [
    path.join(stores.home, 'node.secret'),
    path.join(userHome, '.config', 'litellm', 'api-key'),
    ...automation,
  ]) {
    const value = (await optionalText(file))?.trim();
    if (value && value.length >= 8) secretValues.push(value);
  }
  const usernames = new Set([os.userInfo().username]);
  const machines = new Set<string>();
  for (const name of await jsonFiles(stores.pool)) {
    const pool = await readJson(path.join(stores.pool, name));
    if (typeof pool?.machine === 'string') machines.add(pool.machine);
    for (const value of [pool?.sshTarget, pool?.ssh_target, pool?.host]) {
      if (typeof value === 'string' && value.includes('@')) usernames.add(value.split('@')[0]!);
    }
  }
  return { secretValues, usernames: [...usernames], machines: [...machines] };
}
