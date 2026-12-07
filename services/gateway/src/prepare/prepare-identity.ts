import path from 'node:path';

export function prepareIdentityPath(remoteRepo: string, runtimeDir: string): string {
  return path.posix.join(remoteRepo, runtimeDir || '.agent', 'preflight.identity');
}
