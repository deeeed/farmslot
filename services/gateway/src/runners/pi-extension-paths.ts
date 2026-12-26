import path from 'node:path';

import { runnerRuntimeDir } from '../../../../scripts/lib/runner-runtime.cjs';

export function piObservabilityExtensionPath(repo: string, runtimeDir = '.agent'): string {
  return path.posix.join(
    runnerRuntimeDir(repo, runtimeDir),
    '.observability',
    'bin',
    'pi-farmslot-observability.ts',
  );
}

export function piExtensionEntryPath(repo: string, runtimeDir = '.agent'): string {
  return path.posix.join(
    runnerRuntimeDir(repo, runtimeDir),
    '.observability',
    'pi-extension',
    'src',
    'extension.ts',
  );
}
