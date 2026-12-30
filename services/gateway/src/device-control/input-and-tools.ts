import {
  DeviceControlRefusal,
  type DeviceHostToolAction,
  type DeviceInputParams,
  type DeviceToolResult,
  type DeviceToolsHostParams,
  type DeviceToolsHostResult,
  type DeviceToolsUiParams,
  directDeviceMachine,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { isPathInside } from '../core/path.js';
import { relistDevices } from '../fleet/device-fleet-inventory.js';
import { resourceRevisions } from '../resources/revisions.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';

import {
  announce,
  assertStillBound,
  type ControlCaller,
  endControl,
  type HeldControl,
  isHeld,
  requireControl,
} from './control-sessions.js';
import { runNodeTool, sendNodeInput, startNodeControl, stopNodeControl } from './node-control.js';
import { requiredText } from './takeover.js';
import { resolveDeviceTarget } from './target.js';

const generation = (value: unknown, name: string): number => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new GatewayMethodError('INVALID_PARAMS', `${name} must be a frame generation`);
};

/** Every packet restates its binding. A mismatch is refused and never re-targeted. */
export async function sendDeviceInput(
  params: DeviceInputParams,
  caller: ControlCaller,
): Promise<void> {
  const controlId = requiredText(params?.controlId, 'controlId');
  const control = requireControl(controlId, caller.clientId, caller.principal);
  const { target } = control.session;
  if (
    params.physicalId !== target.physicalId ||
    params.windowId !== target.windowId ||
    params.handoffEpoch !== target.handoffEpoch
  ) {
    throw new DeviceControlRefusal(
      'STALE_CONTROL_EPOCH',
      'the input names another device, window or epoch than this session holds.',
    );
  }
  const packet = {
    controlId,
    captureGeneration: generation(params.captureGeneration, 'captureGeneration'),
    geometryGeneration: generation(params.geometryGeneration, 'geometryGeneration'),
    event: params.event,
  };
  await assertStillBound(control, false);
  try {
    await sendNodeInput(control.node, packet);
  } catch (error) {
    // The node forgot the session (it restarted or handed the device on): nobody holds it now.
    if (error instanceof DeviceControlRefusal && error.code === 'CONTROL_NOT_HELD') {
      await endControl(control, 'node-lost');
    }
    throw error;
  }
}

export async function runUiTool(
  params: DeviceToolsUiParams,
  caller: ControlCaller,
): Promise<DeviceToolResult> {
  const slotId = requiredText(params?.slotId, 'slotId');
  const resourceId = requiredText(params?.resourceId, 'resourceId');
  const { action } = params;
  if (!action || typeof action !== 'object') {
    throw new GatewayMethodError('INVALID_PARAMS', 'action is required');
  }
  if (action.tool === 'screenshot') {
    const { node, device } = await resolveDeviceTarget(slotId, resourceId, caller);
    return runNodeTool(node, device, action);
  }
  const control = requireControl(
    requiredText(params.controlId, 'controlId'),
    caller.clientId,
    caller.principal,
  );
  const { target } = control.session;
  if (target.slotId !== slotId || target.resourceId !== resourceId) {
    throw new DeviceControlRefusal('CONTROL_NOT_HELD', `you do not control ${resourceId}.`);
  }
  await assertStillBound(control);
  return runNodeTool(control.node, control.device, action);
}

function assertHeld(control: HeldControl): void {
  if (isHeld(control)) return;
  throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'control ended while the tool was running.');
}

/** Booting or reinstalling replaces what input was attached to, so it is attached again. */
async function reattach(control: HeldControl): Promise<void> {
  const { controlId } = control.session;
  // It took a while, and the person may have let go: someone else can hold the device by now.
  assertHeld(control);
  await stopNodeControl(control.node, controlId);
  assertHeld(control);
  const grant = await startNodeControl(control.node, controlId, control.device);
  if (!isHeld(control)) await stopNodeControl(control.node, controlId);
  assertHeld(control);
  control.session = {
    ...control.session,
    inputCapability: grant.inputCapability,
    inputDetail: grant.detail,
  };
}

const SHA256 = /^[0-9a-f]{64}$/;

/** A shared device takes only content the caller pinned; a private one, what its slot built. */
async function pinnedArtifact(
  control: HeldControl,
  action: Extract<DeviceHostToolAction, { tool: 'install-build' }>,
): Promise<{ path: string; sha256: string }> {
  const path = requiredText(action.path, 'path', 4096);
  const sha256 = action.sha256?.toLowerCase();
  if (sha256 !== undefined && !SHA256.test(sha256)) {
    throw new DeviceControlRefusal('SEALED_ARTIFACT_REQUIRED', 'sha256 must be 64 hex digits.');
  }
  const { target } = control.session;
  if (!sha256 && (target.shared || directDeviceMachine(target.slotId) !== undefined)) {
    throw new DeviceControlRefusal(
      'SEALED_ARTIFACT_REQUIRED',
      'a shared or unmanaged device installs only a build pinned by its sha256.',
    );
  }
  if (!sha256 && !isPathInside((await loadSlotVars(target.slotId)).remoteRepo, path)) {
    throw new DeviceControlRefusal(
      'SEALED_ARTIFACT_REQUIRED',
      `a build outside the checkout of ${target.slotId} needs its sha256.`,
    );
  }
  const digest = await runNodeTool(control.node, control.device, { tool: 'digest-build', path });
  if (!digest.sha256) {
    throw new DeviceControlRefusal(
      'SEALED_ARTIFACT_REQUIRED',
      digest.detail ?? 'the build could not be hashed.',
    );
  }
  // Checked before a shared device is cleaned: a wrong pin must not cost it its window.
  if (sha256 && sha256 !== digest.sha256) {
    throw new DeviceControlRefusal(
      'SEALED_ARTIFACT_REQUIRED',
      'the build does not match its sha256.',
    );
  }
  return { path, sha256: digest.sha256 };
}

/** Into a shared device's window only between a full cleanup and a fresh incoming receipt. */
async function installShared(
  control: HeldControl,
  install: () => Promise<DeviceToolResult>,
): Promise<DeviceToolResult> {
  const { controlId, target } = control.session;
  let result: DeviceToolResult = { ok: false };
  control.reinstalling = true;
  try {
    const window = await getRuntimeCapabilityRegistry().installInControlledWindow({
      windowId: target.windowId!,
      controlId,
      install: async () => {
        result = await install();
        return result.ok
          ? { ok: true }
          : { ok: false, reason: result.detail ?? 'the install failed' };
      },
    });
    control.session = {
      ...control.session,
      target: { ...target, handoffEpoch: window.handoffEpoch },
    };
    return result;
  } catch (error) {
    await endControl(control, 'stale-target');
    throw error;
  } finally {
    control.reinstalling = false;
  }
}

async function runHostAction(
  control: HeldControl,
  action: DeviceHostToolAction,
): Promise<DeviceToolResult> {
  const { node, device } = control;
  if (action.tool === 'boot') return runNodeTool(node, device, { tool: 'boot' });
  if (action.tool === 'shutdown') {
    await stopNodeControl(node, control.session.controlId);
    return runNodeTool(node, device, { tool: 'shutdown' });
  }
  if (action.tool !== 'install-build') {
    throw new GatewayMethodError('INVALID_PARAMS', 'Unknown host tool');
  }
  const artifact = await pinnedArtifact(control, action);
  const install = () => runNodeTool(node, device, { tool: 'install-build', artifact });
  return control.session.target.shared ? installShared(control, install) : install();
}

export async function runHostTool(
  params: DeviceToolsHostParams,
  caller: ControlCaller,
): Promise<DeviceToolsHostResult> {
  const controlId = requiredText(params?.controlId, 'controlId');
  const { action } = params;
  if (!action || typeof action !== 'object') {
    throw new GatewayMethodError('INVALID_PARAMS', 'action is required');
  }
  const control = requireControl(controlId, caller.clientId, caller.principal);
  await assertStillBound(control);
  const result = await runHostAction(control, action);
  const switched = action.tool !== 'install-build';
  // First, because it waits for a machine that is still busy booting to answer again.
  if (switched) await relistDevices(control.device);
  try {
    if (result.ok) await reattach(control);
  } finally {
    // A boot or shutdown also reaches the device list every client shows.
    if (switched) {
      if (isHeld(control)) announce(caller.broadcast, control.session.target, { held: true });
      else resourceRevisions.advance({ family: 'capabilities' });
    }
  }
  return { ...result, session: control.session };
}
