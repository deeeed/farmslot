import type {
  IsolationCheckResult,
  IsolationIncomingCheck,
  IsolationOutgoingStep,
  IsolationPostcondition,
} from '@farmslot/protocol';

import type { SharedDeviceHostAdapter, SharedDeviceHostContext } from './handoff.js';
import {
  type HostExec,
  MARKER,
  policyBundles,
  quote,
  TIMEOUT_MS,
  verdict,
} from './host-adapter-common.js';

/** iOS simulators, inspected through CoreSimulator's own `dataPath` on the host. */

interface SimDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable: boolean;
  dataPath: string;
}

async function device(exec: HostExec, context: SharedDeviceHostContext): Promise<SimDevice | null> {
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
  exec: HostExec,
  context: SharedDeviceHostContext,
  ids: readonly string[],
  kinds: readonly string[],
): Promise<IsolationCheckResult> {
  const sim = await device(exec, context);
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

async function markerPath(exec: HostExec, context: SharedDeviceHostContext) {
  const sim = await device(exec, context);
  return sim ? `${sim.dataPath}/${MARKER}` : null;
}

async function clearAppData(
  exec: HostExec,
  context: SharedDeviceHostContext,
  udid: string,
  bundleIds: readonly string[],
): Promise<IsolationCheckResult> {
  for (const bundle of bundleIds) {
    const cleared = await exec(
      context.slotId,
      `c=$(xcrun simctl get_app_container ${udid} ${quote(bundle)} data 2>/dev/null) || exit 0; ` +
        `[ -n "$c" ] && find "$c" -mindepth 1 -maxdepth 1 -exec rm -rf {} +`,
      TIMEOUT_MS,
    );
    if (cleared.exitCode !== 0) return 'fail';
  }
  return 'pass';
}

/**
 * Run a step that needs a booted simulator. A borrower's release hook may have
 * shut it down already; boot it for the step and shut it down again after.
 */
async function whileBooted(
  exec: HostExec,
  context: SharedDeviceHostContext,
  sim: SimDevice,
  run: () => Promise<IsolationCheckResult>,
): Promise<IsolationCheckResult> {
  if (sim.state === 'Booted') return run();
  const udid = quote(sim.udid);
  const booted = await exec(context.slotId, `xcrun simctl bootstatus ${udid} -b`, TIMEOUT_MS);
  if (booted.exitCode !== 0) return 'inconclusive';
  const result = await run();
  const shutdown = await exec(context.slotId, `xcrun simctl shutdown ${udid}`, TIMEOUT_MS);
  return shutdown.exitCode === 0 ? result : 'inconclusive';
}

async function simulatorStep(
  exec: HostExec,
  step: IsolationOutgoingStep,
  context: SharedDeviceHostContext,
): Promise<IsolationCheckResult> {
  const sim = await device(exec, context);
  if (!sim) return 'inconclusive';
  const udid = quote(sim.udid);
  switch (step.step) {
    case 'clear-app-data':
      return whileBooted(exec, context, sim, () =>
        clearAppData(exec, context, udid, step.bundleIds),
      );
    case 'uninstall-app':
      return whileBooted(exec, context, sim, async () => {
        for (const bundle of step.bundleIds) {
          // Exit status is not the proof: the container check below is.
          await exec(context.slotId, `xcrun simctl uninstall ${udid} ${quote(bundle)}`, TIMEOUT_MS);
        }
        return containersAbsent(exec, context, step.bundleIds, ['Bundle/Application']);
      });
    case 'remove-port-mappings':
      return 'pass'; // Simulators share host networking; no lease-owned mapping exists.
    case 'reset-keychain':
      return whileBooted(exec, context, sim, async () =>
        verdict(
          (await exec(context.slotId, `xcrun simctl keychain ${udid} reset`, TIMEOUT_MS))
            .exitCode === 0,
        ),
      );
    case 'erase-device':
      await exec(context.slotId, `xcrun simctl shutdown ${udid}`, TIMEOUT_MS);
      return verdict(
        (await exec(context.slotId, `xcrun simctl erase ${udid}`, TIMEOUT_MS)).exitCode === 0,
      );
  }
}

async function markerCheck(
  exec: HostExec,
  context: SharedDeviceHostContext,
  write: boolean,
): Promise<IsolationCheckResult> {
  const path = await markerPath(exec, context);
  if (!path) return 'inconclusive';
  if (!write) {
    return verdict(
      (await exec(context.slotId, `[ ! -e ${quote(path)} ]`, TIMEOUT_MS)).exitCode === 0,
    );
  }
  const result = await exec(
    context.slotId,
    `printf %s ${quote(context.windowId)} > ${quote(path)} && cat ${quote(path)}`,
    TIMEOUT_MS,
  );
  return result.exitCode === 0 && result.stdout === context.windowId ? 'pass' : 'inconclusive';
}

async function simulatorCheck(
  exec: HostExec,
  check: IsolationPostcondition | IsolationIncomingCheck,
  context: SharedDeviceHostContext,
): Promise<IsolationCheckResult> {
  const bundles = policyBundles(context);
  switch (check.check) {
    case 'apps-absent':
      return containersAbsent(exec, context, check.bundleIds, ['Bundle/Application']);
    case 'stores-empty':
      return containersAbsent(exec, context, bundles, ['Data/Application', 'Shared/AppGroup']);
    case 'no-lease-port-mappings':
      return 'pass';
    case 'device-healthy': {
      const sim = await device(exec, context);
      return verdict(Boolean(sim?.isAvailable && ['Booted', 'Shutdown'].includes(sim.state)));
    }
    case 'trusted-preflight':
      return containersAbsent(exec, context, bundles, [
        'Bundle/Application',
        'Data/Application',
        'Shared/AppGroup',
      ]);
    case 'marker-absent':
      return markerCheck(exec, context, false);
    case 'marker-written':
      return markerCheck(exec, context, true);
    case 'endpoint-bound':
      if (!context.metroPort) return 'inconclusive';
      return verdict(
        (await exec(context.slotId, `lsof -nP -iTCP:${context.metroPort} -sTCP:LISTEN`, TIMEOUT_MS))
          .exitCode === 0,
      );
    case 'slot-action':
      return 'inconclusive';
  }
}

async function simulatorClearMarker(
  exec: HostExec,
  context: SharedDeviceHostContext,
): Promise<IsolationCheckResult> {
  const path = await markerPath(exec, context);
  if (!path) return 'inconclusive';
  const result = await exec(
    context.slotId,
    `rm -f ${quote(path)} && [ ! -e ${quote(path)} ]`,
    TIMEOUT_MS,
  );
  return verdict(result.exitCode === 0);
}

export function createSimulatorAdapter(exec: HostExec): SharedDeviceHostAdapter {
  return {
    runStep: (step, context) => simulatorStep(exec, step, context),
    check: (check, context) => simulatorCheck(exec, check, context),
    clearMarker: (context) => simulatorClearMarker(exec, context),
  };
}
