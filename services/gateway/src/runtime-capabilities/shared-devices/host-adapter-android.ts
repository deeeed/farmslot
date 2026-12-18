import type {
  IsolationCheckResult,
  IsolationIncomingCheck,
  IsolationOutgoingStep,
  IsolationPostcondition,
} from '@farmslot/protocol';

import type { SharedDeviceHostAdapter, SharedDeviceHostContext } from './handoff.js';
import {
  ANDROID_MARKER,
  type HostExec,
  policyBundles,
  quote,
  TIMEOUT_MS,
  verdict,
} from './host-adapter-common.js';

/** Dedicated Android devices and emulators, inspected with `adb` on the host. */

function adb(exec: HostExec, context: SharedDeviceHostContext, args: string) {
  const serial = context.device.identity.adb_serial;
  return serial
    ? exec(context.slotId, `adb -s ${quote(serial)} ${args}`, TIMEOUT_MS)
    : Promise.resolve({ stdout: '', stderr: 'no adb_serial', exitCode: 2 });
}

async function packagesAbsent(
  exec: HostExec,
  context: SharedDeviceHostContext,
  bundles: readonly string[],
): Promise<IsolationCheckResult> {
  const listed = await adb(exec, context, 'shell pm list packages');
  if (listed.exitCode !== 0) return 'inconclusive';
  const installed = new Set(
    listed.stdout.split('\n').map((line) => line.trim().replace(/^package:/, '')),
  );
  return verdict(bundles.every((bundle) => !installed.has(bundle)));
}

async function storesEmpty(
  exec: HostExec,
  context: SharedDeviceHostContext,
  bundles: readonly string[],
): Promise<IsolationCheckResult> {
  for (const bundle of bundles) {
    for (const root of ['data', 'media', 'obb']) {
      const result = await adb(
        exec,
        context,
        `shell 'if [ -e /sdcard/Android/${root}/${bundle} ]; then echo present; elif [ -r /sdcard/Android/${root} ]; then echo absent; else echo unreadable; fi'`,
      );
      const state = result.stdout.trim();
      if (result.exitCode !== 0 || state === 'unreadable') return 'inconclusive';
      if (state !== 'absent') return 'fail';
    }
  }
  return 'pass';
}

/** `adb reverse` entries whose host side is this lease's Metro port. */
async function leaseMappings(
  exec: HostExec,
  context: SharedDeviceHostContext,
): Promise<string[] | null> {
  const listed = await adb(exec, context, 'reverse --list');
  if (listed.exitCode !== 0) return null;
  if (!context.metroPort) return [];
  return listed.stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.at(-1) === `tcp:${context.metroPort}`)
    .map((parts) => parts.at(-2) ?? '');
}

async function forEachInstalled(
  exec: HostExec,
  context: SharedDeviceHostContext,
  bundleIds: readonly string[],
  command: (bundle: string) => string,
): Promise<boolean> {
  for (const bundle of bundleIds) {
    if ((await packagesAbsent(exec, context, [bundle])) === 'pass') continue;
    if ((await adb(exec, context, command(bundle))).exitCode !== 0) return false;
  }
  return true;
}

async function androidStep(
  exec: HostExec,
  step: IsolationOutgoingStep,
  context: SharedDeviceHostContext,
): Promise<IsolationCheckResult> {
  switch (step.step) {
    case 'clear-app-data':
      return verdict(
        await forEachInstalled(exec, context, step.bundleIds, (b) => `shell pm clear ${quote(b)}`),
      );
    case 'uninstall-app':
      for (const bundle of step.bundleIds) {
        // The package listing below proves the uninstall, not each exit code.
        if ((await packagesAbsent(exec, context, [bundle])) === 'pass') continue;
        await adb(exec, context, `uninstall ${quote(bundle)}`);
      }
      return packagesAbsent(exec, context, step.bundleIds);
    case 'remove-port-mappings': {
      const mappings = await leaseMappings(exec, context);
      if (!mappings) return 'inconclusive';
      for (const devicePort of mappings) {
        // Only mappings recorded for this lease's port; never another lease's.
        const removed = await adb(exec, context, `reverse --remove ${quote(devicePort)}`);
        if (removed.exitCode !== 0) return 'fail';
      }
      return 'pass';
    }
    case 'reset-keychain':
    case 'erase-device':
      return 'inconclusive'; // No trusted host adapter for a device-wide wipe on Android.
  }
}

async function androidCheck(
  exec: HostExec,
  check: IsolationPostcondition | IsolationIncomingCheck,
  context: SharedDeviceHostContext,
): Promise<IsolationCheckResult> {
  const bundles = policyBundles(context);
  switch (check.check) {
    case 'apps-absent':
      return packagesAbsent(exec, context, check.bundleIds);
    case 'stores-empty':
      return storesEmpty(exec, context, bundles);
    case 'no-lease-port-mappings': {
      const mappings = await leaseMappings(exec, context);
      return mappings ? verdict(mappings.length === 0) : 'inconclusive';
    }
    case 'device-healthy':
      return verdict((await adb(exec, context, 'get-state')).stdout.trim() === 'device');
    case 'trusted-preflight': {
      const apps = await packagesAbsent(exec, context, bundles);
      return apps === 'pass' ? storesEmpty(exec, context, bundles) : apps;
    }
    case 'marker-absent': {
      const result = await adb(exec, context, `shell 'test ! -e ${ANDROID_MARKER} && echo absent'`);
      return verdict(result.stdout.trim() === 'absent');
    }
    case 'marker-written': {
      const result = await adb(
        exec,
        context,
        `shell 'printf %s ${context.windowId} > ${ANDROID_MARKER} && cat ${ANDROID_MARKER}'`,
      );
      return result.stdout.trim() === context.windowId ? 'pass' : 'inconclusive';
    }
    case 'endpoint-bound': {
      const mappings = await leaseMappings(exec, context);
      if (!mappings || !context.metroPort) return 'inconclusive';
      return verdict(mappings.length > 0);
    }
    case 'slot-action':
      return 'inconclusive';
  }
}

export function createAndroidAdapter(exec: HostExec): SharedDeviceHostAdapter {
  return {
    runStep: (step, context) => androidStep(exec, step, context),
    check: (check, context) => androidCheck(exec, check, context),
    clearMarker: async (context) => {
      const result = await adb(
        exec,
        context,
        `shell 'rm -f ${ANDROID_MARKER}; test ! -e ${ANDROID_MARKER} && echo absent'`,
      );
      return verdict(result.stdout.trim() === 'absent');
    },
  };
}
