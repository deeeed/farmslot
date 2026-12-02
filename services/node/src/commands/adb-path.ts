import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function androidPlatformToolsDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const sdkRoot of [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    path.join(homeDir, 'Library', 'Android', 'sdk'),
    path.join(homeDir, 'Android', 'Sdk'),
  ]) {
    if (!sdkRoot) continue;
    const platformTools = path.join(sdkRoot, 'platform-tools');
    if (seen.has(platformTools)) continue;
    seen.add(platformTools);
    if (existsSync(platformTools)) dirs.push(platformTools);
  }
  return dirs;
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the `adb` binary across PATH and standard Android SDK / Homebrew
 * locations so launchd-managed nodes (whose PATH omits Android platform-tools)
 * can spawn adb without ENOENT.
 */
export function resolveAdbBinary(options?: { env?: NodeJS.ProcessEnv; homeDir?: string }): string {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir) add(path.join(dir, 'adb'));
  }
  for (const sdkRoot of [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    path.join(homeDir, 'Library', 'Android', 'sdk'),
    path.join(homeDir, 'Android', 'Sdk'),
  ]) {
    if (sdkRoot) add(path.join(sdkRoot, 'platform-tools', 'adb'));
  }
  add('/opt/homebrew/bin/adb');
  add('/usr/local/bin/adb');

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return 'adb';
}
