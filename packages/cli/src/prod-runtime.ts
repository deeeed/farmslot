// prod-runtime.ts — the compiled ("prod") gateway and node: which entry runs, and whether the
// built output (services/*/dist, apps/command-center/ui/dist) matches the checkout's sources.
// A compiled entry is plain `node <dist>/index.js`: no TSX loader and no source watching.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { staleDists } from '../../../scripts/build-dist-atomic.mjs';

export { uiBuildState } from '../../../scripts/build-ui-atomic.mjs';

export type ProdService = 'gateway' | 'node';
export type BuildState = 'current' | 'stale' | 'missing';

export const SERVICE_PACKAGES: Record<ProdService, string> = {
  gateway: '@farmslot/gateway',
  node: '@farmslot/node',
};

export interface ServiceEntry {
  /** True when the entry is the compiled dist/index.js run by plain node. */
  compiled: boolean;
  command: string;
  args: string[];
  /** The script path the process runs, as it appears in its command line. */
  entry: string;
}

export const compiledEntryPath = (root: string, service: ProdService): string =>
  join(root, 'services', service, 'dist', 'index.js');

export const sourceEntryPath = (root: string, service: ProdService): string =>
  join(root, 'services', service, 'src', 'index.ts');

/**
 * Whether a service's dist/ is present and built from the checkout's current sources: its own
 * build receipt (dist/.build-hash, written by build-dist-atomic and by the package's own build
 * script) and that of every workspace package it builds against match their current inputs. A
 * dependency dist/ without a receipt cannot show which sources it came from, so it is stale.
 */
export function serviceBuildState(root: string, service: ProdService): BuildState {
  if (!existsSync(compiledEntryPath(root, service))) return 'missing';
  return staleDists(root, [SERVICE_PACKAGES[service]]).length > 0 ? 'stale' : 'current';
}

/**
 * The compiled entry when its dist/ is current, otherwise the TSX source entry. A stale build
 * would run code the checkout no longer has, so it never wins over the sources.
 */
export function serviceEntry(root: string, service: ProdService): ServiceEntry {
  if (serviceBuildState(root, service) === 'current') {
    const entry = compiledEntryPath(root, service);
    return { compiled: true, command: process.execPath, args: [entry], entry };
  }
  const entry = sourceEntryPath(root, service);
  return {
    compiled: false,
    command: join(root, 'node_modules', '.bin', 'tsx'),
    args: [entry],
    entry,
  };
}

export const uiDistIndex = (root: string): string =>
  join(root, 'apps', 'command-center', 'ui', 'dist', 'index.html');
