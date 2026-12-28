/**
 * Opaque account references for URLs and analytics: an HMAC of the canonical account identity under
 * a key only this gateway holds. A plain hash of an email could be reversed by trying addresses.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  canonicalAccountIdentities,
  type ProviderAccountsSnapshot,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerUsageMirror,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';

import { AMBIENT_ACCOUNT_LABEL } from './provider-accounts.js';

const KEY_BYTES = 32;
let cached: { file: string; key: Buffer } | undefined;

function keyFile(): string {
  if (isGatewayTestProcess(process.env, process.argv))
    return path.join(isolatedTestPath('farmslot-test-account-ref'), 'account-ref.key');
  return path.join(currentFarmPaths('gateway').config, 'account-ref.key');
}

function readKey(file: string): Buffer | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const key = Buffer.from(text.trim(), 'base64url');
  // Replacing a damaged key would silently orphan every recorded reference.
  if (key.length !== KEY_BYTES) throw new Error('The account reference key file is damaged');
  return key;
}

/** The persisted key, so references recorded in analytics keep naming the same account. */
function referenceKey(): Buffer {
  const file = keyFile();
  if (cached?.file === file) return cached.key;
  let key = readKey(file);
  if (!key) {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      writeFileSync(file, randomBytes(KEY_BYTES).toString('base64url'), {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      // Another process of this farm created it first; its key is the one to use.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    key = readKey(file);
    if (!key) throw new Error('The account reference key could not be stored');
  }
  cached = { file, key };
  return key;
}

export function accountRefFor(identity: string): string {
  const digest = createHmac('sha256', referenceKey()).update(identity.trim().toLowerCase());
  return `acct_${digest.digest('hex').slice(0, 24)}`;
}

let reported: string | undefined;

/**
 * The reference, or null while the key cannot be used. References only name usage: losing them must
 * not fail the usage record, profile switch, quota snapshot or failover that asked for one.
 */
export function accountRefOrNull(identity: string): string | null {
  try {
    return accountRefFor(identity);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== reported) console.warn(`[accounts] usage stays unattributed: ${message}`);
    reported = message;
    return null;
  }
}

function withRefs(
  usage: ProviderRunnerUsageMirror,
  runner: string,
  machine: string,
  profile: string,
): ProviderRunnerUsageMirror {
  const primary = usage.accountIdentity?.trim().toLowerCase();
  const identities = [
    ...new Set([
      ...(primary ? [primary] : []),
      ...canonicalAccountIdentities(runner, { email: usage.accountEmail }),
    ]),
  ];
  // A login of unknown account is only itself: never merged with, or charged to, another one.
  if (!identities.length) {
    const accountRef = accountRefOrNull(`|${runner}|${machine}|${profile}`);
    return accountRef ? { ...usage, accountRef } : usage;
  }
  const [ref, ...aliases] = identities.flatMap((identity) => accountRefOrNull(identity) ?? []);
  if (!ref) return usage;
  return { ...usage, accountRef: ref, ...(aliases.length ? { accountRefAliases: aliases } : {}) };
}

function runnerWithRefs(
  row: ProviderRunnerAccountStatus,
  machine: string,
): ProviderRunnerAccountStatus {
  const label = row.activeLabel ?? AMBIENT_ACCOUNT_LABEL;
  return {
    ...row,
    ...(row.usage ? { usage: withRefs(row.usage, row.runner, machine, label) } : {}),
    ...(row.seats
      ? {
          seats: row.seats.map((seat) =>
            withRefs(seat, row.runner, machine, seat.seat?.profile ?? label),
          ),
        }
      : {}),
  };
}

export function withAccountRefs<T extends ProviderAccountsSnapshot>(snapshot: T): T {
  return {
    ...snapshot,
    machines: snapshot.machines.map((machine) => ({
      ...machine,
      runners: machine.runners.map((row) => runnerWithRefs(row, machine.machine)),
    })),
  };
}
