import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface ResolveAdbBinaryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  systemBinDirs?: readonly string[];
}

function defaultSystemBinDirs(platform: NodeJS.Platform): readonly string[] {
  if (platform === 'win32') return [];
  if (platform === 'darwin') return ['/opt/homebrew/bin', '/usr/local/bin'];
  return ['/usr/local/bin'];
}

function standardAndroidSdkRoots(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
): string[] {
  const roots: Array<string | undefined> = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local');
    roots.push(path.join(localAppData, 'Android', 'Sdk'), path.join(homeDir, 'Android', 'Sdk'));
  } else {
    roots.push(
      path.join(homeDir, 'Library', 'Android', 'sdk'),
      path.join(homeDir, 'Android', 'Sdk'),
    );
  }
  return roots.map((root) => root?.trim()).filter((root): root is string => Boolean(root));
}

function existingAndroidSdkDirs(
  subdir: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
): string[] {
  const dirs = standardAndroidSdkRoots(env, homeDir, platform).map((root) =>
    path.join(root, subdir),
  );
  return [...new Set(dirs)].filter((dir) => existsSync(dir));
}

export function androidPlatformToolsDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  return existingAndroidSdkDirs('platform-tools', env, homeDir, platform);
}

export function androidEmulatorDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  return existingAndroidSdkDirs('emulator', env, homeDir, platform);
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
export function resolveAdbBinary(options?: ResolveAdbBinaryOptions): string {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const platform = options?.platform ?? process.platform;
  const binaryName = platform === 'win32' ? 'adb.exe' : 'adb';
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const systemBinDirs = options?.systemBinDirs ?? defaultSystemBinDirs(platform);

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  for (const dir of (env.PATH ?? env.Path ?? '').split(pathDelimiter)) {
    if (dir) add(path.join(dir, binaryName));
  }
  for (const sdkRoot of standardAndroidSdkRoots(env, homeDir, platform)) {
    add(path.join(sdkRoot, 'platform-tools', binaryName));
  }
  for (const binDir of systemBinDirs) {
    if (binDir) add(path.join(binDir, binaryName));
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return binaryName;
}
