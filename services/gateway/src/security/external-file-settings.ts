import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { ExternalFileSettings } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { GatewayMethodError } from '../core/method-error.js';
import { publishConfigurationResources } from '../resources/configuration-changes.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';

function settingsPath() {
  return path.join(currentFarmPaths('gateway').config, 'external-files.json');
}

function validateSettings(value: unknown): ExternalFileSettings {
  const roots =
    value && typeof value === 'object' && 'externalFileAllowlistRoots' in value
      ? value.externalFileAllowlistRoots
      : undefined;
  if (!Array.isArray(roots)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Provide a list of external file folders.');
  }
  const normalized = roots.map((root: unknown) => {
    const folder = typeof root === 'string' ? root.trim() : '';
    const clean = path.posix.normalize(folder).replace(/\/$/, '') || '/';
    if (
      /[\x00-\x1f\\]/.test(folder) ||
      !(folder.startsWith('/') || folder === '~' || folder.startsWith('~/')) ||
      !(clean.startsWith('/') || clean === '~' || clean.startsWith('~/'))
    ) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'External file folders must use absolute paths or paths starting with ~/.',
      );
    }
    return clean;
  });
  return { externalFileAllowlistRoots: [...new Set(normalized)] };
}

export async function readExternalFileSettings(): Promise<ExternalFileSettings> {
  try {
    return validateSettings(JSON.parse(await readFile(settingsPath(), 'utf8')));
  } catch (error) {
    // A fresh farm has no allowlist file yet.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { externalFileAllowlistRoots: [] };
    }
    throw error;
  }
}

export async function writeExternalFileSettings(value: unknown): Promise<ExternalFileSettings> {
  const settings = validateSettings(value);
  const file = settingsPath();
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWriteTextFile(file, JSON.stringify(settings, null, 2) + '\n');
  publishConfigurationResources();
  return settings;
}
