// What this host must keep out of any text it exports (ADR-039 Amendment 10, ADR-082).
import { existsSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  gatewayProfileCredentials,
  type GatewayProfilesFile,
  parseGatewayProfilesFile,
  sinkCredentialSecrets,
} from '@farmslot/credential-store';
import {
  currentFarmPaths,
  FARM_AUTOMATION_DIRECTORY,
  resolveReportedFarmPaths,
} from '@farmslot/protocol/node/farm-paths';

import { type EvidenceTextScrubber, evidenceTextScrubber } from './evidence-scrubber.js';
import type { ScrubInputs } from './scrub.js';
import { jsonFiles, optionalText, readJson } from './store-files.js';

/** The gateway home, config folder and pool, and the client profiles file in the node's config. */
export interface HostScrubStores {
  home: string;
  config: string;
  pool: string;
  profiles: string;
}

/** This host's stores, resolved the same way for the CLI and the gateway process. */
export function hostScrubStores(env: NodeJS.ProcessEnv = process.env): HostScrubStores {
  const paths = resolveReportedFarmPaths({ role: 'gateway', env });
  return {
    home: paths.home,
    config: paths.config,
    pool: paths.pool,
    profiles: path.join(currentFarmPaths('node', env).config, 'gateways.json'),
  };
}

/**
 * The client profiles (`gateways.json`), validated as the CLI validates them. A file that is not
 * there has none; one that cannot be read as profiles throws, so the scrubber never runs blind.
 */
export function readGatewayProfiles(file: string): GatewayProfilesFile {
  return existsSync(file)
    ? parseGatewayProfilesFile(readFileSync(file, 'utf8'), file)
    : { gateways: {} };
}

/** The private halves of the CLI's device keys (ADR-087), in `gateway-keys.json` by the profiles. */
async function deviceKeySecrets(profiles: string): Promise<string[]> {
  const text = await optionalText(path.join(path.dirname(profiles), 'gateway-keys.json'));
  return [...(text ?? '').matchAll(/"d"\s*:\s*"([^"]+)"/g)].map((match) => match[1]!);
}

/**
 * Secret values, users and machines the scrubber removes, read from the gateway host: the
 * provider environment (`<home>/providers.env`), the node token (`<home>/node.secret`, or the
 * farm automation secrets the dev gateway uses), the LiteLLM key, and secret-named variables in
 * the exporting shell.
 */
export async function traceScrubInputs(
  stores: HostScrubStores,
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
  // Gateway tokens: the gateway stores only their hashes, so the raw tokens and person-session
  // refresh tokens come from the client profiles on this host (the node role's config).
  for (const credential of gatewayProfileCredentials(readGatewayProfiles(stores.profiles))) {
    if (credential.length >= 8) secretValues.push(credential);
  }
  secretValues.push(...(await deviceKeySecrets(stores.profiles)));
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
    // Local setup writes the node token to the gateway config folder; a dev stack reads it from
    // the home. In the legacy layout the two are the same file.
    path.join(stores.config, 'node.secret'),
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

/**
 * The evidence scrubber with this host's secrets, users and machine names, refusing text that
 * names a gateway of the client profiles. The CLI's `recipe bundle` and the gateway's package
 * preparation both build bundles through it.
 */
export async function hostEvidenceScrubber(
  stores: HostScrubStores = hostScrubStores(),
  userHome = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<EvidenceTextScrubber> {
  return evidenceTextScrubber(
    await traceScrubInputs(stores, userHome, env),
    Object.values(readGatewayProfiles(stores.profiles).gateways).map((profile) => profile.url),
  );
}
