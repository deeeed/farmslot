import type { GatewayDoctorSection } from '@farmslot/protocol';

import { resolveAdbBinary } from '../core/adb-path.js';

export interface DoctorCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  message?: string;
  code?: string;
  killed?: boolean;
}

export type DoctorCommandRunner = (command: string, args: string[]) => Promise<DoctorCommandResult>;

export interface AndroidSectionDeps {
  runCommand: DoctorCommandRunner;
  resolveAdb?: () => string;
}

export const ADB_NOT_FOUND_DETAIL = 'adb not found on PATH or in Android SDK platform-tools';
export const ADB_TIMEOUT_DETAIL = 'adb devices timed out (adb daemon may still be starting)';
export const ADB_NOT_FOUND_HINT =
  'Install Android platform-tools and ensure `adb` is on PATH, under ANDROID_HOME/ANDROID_SDK_ROOT, or in a standard Android SDK platform-tools directory.';
const ADB_FAILED_HINT =
  'Verify `adb devices` runs cleanly, or check ANDROID_HOME/ANDROID_SDK_ROOT and PATH.';

export function countConnectedAdbDevices(stdout: string): number {
  return stdout
    .split(/\r?\n/)
    .slice(1)
    .filter((line) => line.trim().endsWith('\tdevice')).length;
}

export function adbSummary(stdout: string): string {
  const devices = countConnectedAdbDevices(stdout);
  return devices > 0
    ? `${devices} Android device(s) connected`
    : 'adb available; no Android devices connected';
}

function isAdbTimeout(adb: DoctorCommandResult): boolean {
  return Boolean(adb.killed || adb.code === 'ETIMEDOUT');
}

function adbFailureDetail(adb: DoctorCommandResult): string {
  if (adb.code === 'ENOENT') return ADB_NOT_FOUND_DETAIL;
  if (isAdbTimeout(adb)) return ADB_TIMEOUT_DETAIL;
  return adb.stderr.trim() || adb.message?.trim() || ADB_NOT_FOUND_DETAIL;
}

function adbFailureHint(adb: DoctorCommandResult): string {
  if (adb.code === 'ENOENT') return ADB_NOT_FOUND_HINT;
  if (isAdbTimeout(adb) || adb.stderr.trim() || adb.message?.trim()) return ADB_FAILED_HINT;
  return ADB_NOT_FOUND_HINT;
}

export async function androidSection(deps: AndroidSectionDeps): Promise<GatewayDoctorSection> {
  const adbBinary = (deps.resolveAdb ?? resolveAdbBinary)();
  const adb = await deps.runCommand(adbBinary, ['devices']);
  const connectedDevices = adb.ok ? countConnectedAdbDevices(adb.stdout) : 0;
  return {
    id: 'android',
    label: 'Android',
    checks: [
      {
        id: 'adb',
        label: 'ADB',
        ok: adb.ok,
        warn: adb.ok && connectedDevices === 0,
        detail: adb.ok ? adbSummary(adb.stdout) : adbFailureDetail(adb),
        hint: adb.ok ? undefined : adbFailureHint(adb),
      },
    ],
  };
}
