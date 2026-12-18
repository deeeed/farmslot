import type {
  ExecResult,
  IsolationCheckResult,
  IsolationIncomingCheck,
  IsolationOutgoingStep,
  IsolationPostcondition,
} from '@farmslot/protocol';

import type { SharedDeviceHostAdapter, SharedDeviceHostContext } from './handoff.js';

/**
 * The trusted host adapter for Lean V1 device classes (ADR-080 B5.1 table).
 *
 * Simulators are inspected on the host through CoreSimulator's own data path
 * (`simctl list -j` `dataPath`): container metadata names every installed app
 * and data container, booted or not, without launching anything. Android is
 * inspected with `adb`. Identities and bundle ids reach these command lines
 * only after config-load charset validation; they are still single-quoted.
 */
export type HostExec = (slotId: string, command: string, timeoutMs: number) => Promise<ExecResult>;

const TIMEOUT_MS = 60_000;
const MARKER = '.farmslot-isolation-marker';
const ANDROID_MARKER = `/data/local/tmp/${MARKER}`;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function policyBundles(context: SharedDeviceHostContext): string[] {
  return [
    ...new Set(
      context.policy.outgoing.flatMap((step) => ('bundleIds' in step ? step.bundleIds : [])),
    ),
  ];
}

function verdict(ok: boolean): IsolationCheckResult {
  return ok ? 'pass' : 'fail';
}

interface SimDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable: boolean;
  dataPath: string;
}

function createSimulatorAdapter(exec: HostExec): SharedDeviceHostAdapter {
  async function device(context: SharedDeviceHostContext): Promise<SimDevice | null> {
    const id = context.device.identity.udid ?? context.device.identity.simulator;
    const result = await exec(context.slotId, 'xcrun simctl list devices -j', TIMEOUT_MS);
    if (result.exitCode !== 0 || !id) return null;
    const parsed = JSON.parse(result.stdout) as { devices: Record<string, SimDevice[]> };
    const matches = Object.values(parsed.devices)
      .flat()
      .filter((candidate) => candidate.udid === id || candidate.name === id);
    return matches.length === 1 ? matches[0]! : null;
  }

  /** Container metadata naming any of these ids: `fail` when found, `inconclusive` if unreadable. */
  async function containersAbsent(
    context: SharedDeviceHostContext,
    ids: readonly string[],
    kinds: readonly string[],
  ): Promise<IsolationCheckResult> {
    const sim = await device(context);
    if (!sim) return 'inconclusive';
    for (const kind of kinds) {
      const root = `${sim.dataPath}/Containers/${kind}`;
      for (const id of ids) {
        const result = await exec(
          context.slotId,
          `[ ! -d ${quote(root)} ] || grep -rlaF --include=.com.apple.mobile_container_manager.metadata.plist ${quote(id)} ${quote(root)}`,
          TIMEOUT_MS,
        );
        // grep: 0 = found, 1 = nothing, 2 = unreadable.
        if (result.exitCode === 0 && result.stdout.trim()) return 'fail';
        if (result.exitCode !== 0 && result.exitCode !== 1) return 'inconclusive';
      }
    }
    return 'pass';
  }

  const marker = async (context: SharedDeviceHostContext) => {
    const sim = await device(context);
    return sim ? `${sim.dataPath}/${MARKER}` : null;
  };

  return {
    async runStep(step: IsolationOutgoingStep, context) {
      const sim = await device(context);
      if (!sim) return 'inconclusive';
      const udid = quote(sim.udid);
      switch (step.step) {
        case 'clear-app-data':
          for (const bundle of step.bundleIds) {
            const cleared = await exec(
              context.slotId,
              `c=$(xcrun simctl get_app_container ${udid} ${quote(bundle)} data 2>/dev/null) || exit 0; ` +
                `[ -n "$c" ] && find "$c" -mindepth 1 -maxdepth 1 -exec rm -rf {} +`,
              TIMEOUT_MS,
            );
            if (cleared.exitCode !== 0) return 'fail';
          }
          return 'pass';
        case 'uninstall-app':
          for (const bundle of step.bundleIds) {
            // A shut-down simulator refuses simctl uninstall; the container
            // check below is what proves the app is gone either way.
            await exec(
              context.slotId,
              `xcrun simctl uninstall ${udid} ${quote(bundle)}`,
              TIMEOUT_MS,
            );
          }
          return containersAbsent(context, step.bundleIds, ['Bundle/Application']);
        case 'remove-port-mappings':
          return 'pass'; // Simulators share host networking; no lease-owned mapping exists.
        case 'reset-keychain':
          return verdict(
            (await exec(context.slotId, `xcrun simctl keychain ${udid} reset`, TIMEOUT_MS))
              .exitCode === 0,
          );
        case 'erase-device':
          await exec(context.slotId, `xcrun simctl shutdown ${udid}`, TIMEOUT_MS);
          return verdict(
            (await exec(context.slotId, `xcrun simctl erase ${udid}`, TIMEOUT_MS)).exitCode === 0,
          );
      }
    },
    async check(check: IsolationPostcondition | IsolationIncomingCheck, context) {
      const bundles = policyBundles(context);
      switch (check.check) {
        case 'apps-absent':
          return containersAbsent(context, check.bundleIds, ['Bundle/Application']);
        case 'stores-empty':
          return containersAbsent(context, bundles, ['Data/Application', 'Shared/AppGroup']);
        case 'no-lease-port-mappings':
          return 'pass';
        case 'device-healthy': {
          const sim = await device(context);
          return verdict(Boolean(sim?.isAvailable && ['Booted', 'Shutdown'].includes(sim.state)));
        }
        case 'trusted-preflight': {
          const apps = await containersAbsent(context, bundles, [
            'Bundle/Application',
            'Data/Application',
            'Shared/AppGroup',
          ]);
          return apps;
        }
        case 'marker-absent': {
          const path = await marker(context);
          if (!path) return 'inconclusive';
          const result = await exec(context.slotId, `[ ! -e ${quote(path)} ]`, TIMEOUT_MS);
          return verdict(result.exitCode === 0);
        }
        case 'marker-written': {
          const path = await marker(context);
          if (!path) return 'inconclusive';
          const result = await exec(
            context.slotId,
            `printf %s ${quote(context.windowId)} > ${quote(path)} && cat ${quote(path)}`,
            TIMEOUT_MS,
          );
          return result.exitCode === 0 && result.stdout === context.windowId
            ? 'pass'
            : 'inconclusive';
        }
        case 'endpoint-bound':
          if (!context.metroPort) return 'inconclusive';
          return verdict(
            (
              await exec(
                context.slotId,
                `lsof -nP -iTCP:${context.metroPort} -sTCP:LISTEN`,
                TIMEOUT_MS,
              )
            ).exitCode === 0,
          );
        case 'slot-action':
          return 'inconclusive';
      }
    },
    async clearMarker(context) {
      const path = await marker(context);
      if (!path) return 'inconclusive';
      const result = await exec(
        context.slotId,
        `rm -f ${quote(path)} && [ ! -e ${quote(path)} ]`,
        TIMEOUT_MS,
      );
      return verdict(result.exitCode === 0);
    },
  };
}

function createAndroidAdapter(exec: HostExec): SharedDeviceHostAdapter {
  const adb = (context: SharedDeviceHostContext, args: string) => {
    const serial = context.device.identity.adb_serial;
    return serial
      ? exec(context.slotId, `adb -s ${quote(serial)} ${args}`, TIMEOUT_MS)
      : Promise.resolve({ stdout: '', stderr: 'no adb_serial', exitCode: 2 });
  };

  async function packagesAbsent(
    context: SharedDeviceHostContext,
    bundles: readonly string[],
  ): Promise<IsolationCheckResult> {
    const listed = await adb(context, 'shell pm list packages');
    if (listed.exitCode !== 0) return 'inconclusive';
    const installed = new Set(
      listed.stdout.split('\n').map((line) => line.trim().replace(/^package:/, '')),
    );
    return verdict(bundles.every((bundle) => !installed.has(bundle)));
  }

  async function storesEmpty(
    context: SharedDeviceHostContext,
    bundles: readonly string[],
  ): Promise<IsolationCheckResult> {
    for (const bundle of bundles) {
      for (const root of ['data', 'media', 'obb']) {
        const result = await adb(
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
  async function leaseMappings(context: SharedDeviceHostContext): Promise<string[] | null> {
    const listed = await adb(context, 'reverse --list');
    if (listed.exitCode !== 0) return null;
    if (!context.metroPort) return [];
    return listed.stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.at(-1) === `tcp:${context.metroPort}`)
      .map((parts) => parts.at(-2) ?? '');
  }

  return {
    async runStep(step, context) {
      switch (step.step) {
        case 'clear-app-data':
          for (const bundle of step.bundleIds) {
            if ((await packagesAbsent(context, [bundle])) === 'pass') continue;
            const cleared = await adb(context, `shell pm clear ${quote(bundle)}`);
            if (cleared.exitCode !== 0) return 'fail';
          }
          return 'pass';
        case 'uninstall-app':
          for (const bundle of step.bundleIds) {
            if ((await packagesAbsent(context, [bundle])) === 'pass') continue;
            await adb(context, `uninstall ${quote(bundle)}`);
          }
          return packagesAbsent(context, step.bundleIds);
        case 'remove-port-mappings': {
          const mappings = await leaseMappings(context);
          if (!mappings) return 'inconclusive';
          for (const devicePort of mappings) {
            // Only mappings recorded for this lease's port; never another lease's.
            const removed = await adb(context, `reverse --remove ${quote(devicePort)}`);
            if (removed.exitCode !== 0) return 'fail';
          }
          return 'pass';
        }
        case 'reset-keychain':
        case 'erase-device':
          return 'inconclusive'; // No trusted host adapter for a device-wide wipe on Android.
      }
    },
    async check(check, context) {
      const bundles = policyBundles(context);
      switch (check.check) {
        case 'apps-absent':
          return packagesAbsent(context, check.bundleIds);
        case 'stores-empty':
          return storesEmpty(context, bundles);
        case 'no-lease-port-mappings': {
          const mappings = await leaseMappings(context);
          return mappings ? verdict(mappings.length === 0) : 'inconclusive';
        }
        case 'device-healthy':
          return verdict((await adb(context, 'get-state')).stdout.trim() === 'device');
        case 'trusted-preflight': {
          const apps = await packagesAbsent(context, bundles);
          return apps === 'pass' ? storesEmpty(context, bundles) : apps;
        }
        case 'marker-absent': {
          const result = await adb(context, `shell 'test ! -e ${ANDROID_MARKER} && echo absent'`);
          return verdict(result.stdout.trim() === 'absent');
        }
        case 'marker-written': {
          const result = await adb(
            context,
            `shell 'printf %s ${context.windowId} > ${ANDROID_MARKER} && cat ${ANDROID_MARKER}'`,
          );
          return result.stdout.trim() === context.windowId ? 'pass' : 'inconclusive';
        }
        case 'endpoint-bound': {
          const mappings = await leaseMappings(context);
          if (!mappings || !context.metroPort) return 'inconclusive';
          return verdict(mappings.length > 0);
        }
        case 'slot-action':
          return 'inconclusive';
      }
    },
    async clearMarker(context) {
      const result = await adb(
        context,
        `shell 'rm -f ${ANDROID_MARKER}; test ! -e ${ANDROID_MARKER} && echo absent'`,
      );
      return verdict(result.stdout.trim() === 'absent');
    },
  };
}

/** One adapter that dispatches on the device class of the window it serves. */
export function createSharedDeviceHostAdapter(exec: HostExec): SharedDeviceHostAdapter {
  const simulator = createSimulatorAdapter(exec);
  const android = createAndroidAdapter(exec);
  const pick = (context: SharedDeviceHostContext) =>
    context.device.deviceClass === 'ios-simulator' ? simulator : android;
  return {
    runStep: (step, context) => pick(context).runStep(step, context),
    check: (check, context) => pick(context).check(check, context),
    clearMarker: (context) => pick(context).clearMarker(context),
  };
}
