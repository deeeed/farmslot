// config-pool-file.ts: how Command Center replaces a pool file. An import adds slots to it from
// another process, so both write under one lock.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { withPoolFileLock } from '@farmslot/slot-config';

import { saveWithConfigBackup } from '../core/config-backups.js';
import { GatewayMethodError } from '../core/method-error.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';

/** Back up and replace `file`. With `expected`, refuse when it no longer holds that text. */
export const savePoolFile = (
  file: string,
  content: () => Promise<string>,
  expected?: string,
): Promise<string> =>
  saveWithConfigBackup('pool', path.basename(file), file, () =>
    withPoolFileLock(file, async () => {
      if (expected !== undefined && (await readFile(file, 'utf-8')) !== expected)
        throw new GatewayMethodError(
          'POOL_CONFIG_CONFLICT',
          `${path.basename(file)} changed since you opened it, for example by an import that added slots. Reload it and make your edit again.`,
        );
      await atomicWriteTextFile(file, await content());
    }),
  );
