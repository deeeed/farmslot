// Operator default for new interactive sessions (Farmslot Chat or tmux), shared by every client.
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_SESSION_TRANSPORT,
  isSessionTransport,
  type SessionTransport,
  type SessionTransportSettings,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { GatewayMethodError } from '../core/method-error.js';
import { publishConfigurationResources } from '../resources/configuration-changes.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';

function settingsPath(): string {
  return path.join(currentFarmPaths('gateway').config, 'session-transport.json');
}

function parseTransport(value: unknown): SessionTransport {
  const transport =
    value && typeof value === 'object' && 'defaultTransport' in value
      ? value.defaultTransport
      : undefined;
  if (!isSessionTransport(transport))
    throw new GatewayMethodError('INVALID_PARAMS', 'defaultTransport must be native or tmux');
  return transport;
}

export async function readSessionTransportSettings(): Promise<SessionTransportSettings> {
  let raw: string;
  try {
    raw = await readFile(settingsPath(), 'utf8');
  } catch (error) {
    // No saved choice yet: Farmslot Chat is the default.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { defaultTransport: DEFAULT_SESSION_TRANSPORT, configured: false };
    throw error;
  }
  return { defaultTransport: parseTransport(JSON.parse(raw)), configured: true };
}

export async function writeSessionTransportSettings(
  value: unknown,
): Promise<SessionTransportSettings> {
  const defaultTransport = parseTransport(value);
  const file = settingsPath();
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWriteTextFile(file, JSON.stringify({ defaultTransport }, null, 2) + '\n');
  publishConfigurationResources();
  return { defaultTransport, configured: true };
}
