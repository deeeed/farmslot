import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type DeviceControlChangedPayload,
  type DeviceControlRefusalCode,
  type DeviceControlReleaseParams,
  type DeviceControlSession,
  type DeviceControlTakeOverParams,
  type DeviceControlTakeOverResult,
  type DeviceInputParams,
  type DeviceToolResult,
  type DeviceToolsHostParams,
  type DeviceToolsHostResult,
  type DeviceToolsUiParams,
  Events,
  Methods,
} from '@farmslot/protocol';

import type { GatewayClient } from '../../lib/gateway-client';

import { controlRefusalText, errorCode, errorText } from './device-control-refusal';
import { DeviceGesture, type DeviceInputPacket, inputPacket } from './device-gesture';
import type { PaintedFrame } from './device-player-html';
import type { StreamTarget } from './device-stream-socket';
import type { DeviceAction } from './device-tools-model';

const TAKE_OVER_TIMEOUT_MS = 45_000;
const INPUT_TIMEOUT_MS = 5_000;
const TOOL_TIMEOUT_MS = 60_000;
/** An install copies, hashes and installs a whole build, and cleans a shared device first. */
const HOST_TOOL_TIMEOUT_MS = 10 * 60_000;

/** The session is gone. Every other ending arrives as an event, so nothing stays held unseen. */
const SESSION_OVER: DeviceControlRefusalCode = 'CONTROL_NOT_HELD';

/** A run started after the fleet said there was none: the person has to agree to stop it. */
const DEVICE_IN_USE: DeviceControlRefusalCode = 'DEVICE_IN_USE';

const ENDED_BY: Record<NonNullable<DeviceControlChangedPayload['endedBy']>, string> = {
  disconnect: 'Control ended: the connection dropped.',
  revoked: 'Control ended: your access was revoked.',
  'stale-target': 'Control ended: the device moved to another lease.',
  'node-lost': 'Control ended: the device’s host went offline.',
};

async function sendInput(
  client: GatewayClient,
  { controlId, target }: DeviceControlSession,
  packet: DeviceInputPacket,
): Promise<void> {
  const params: DeviceInputParams = {
    controlId,
    physicalId: target.physicalId,
    ...(target.windowId ? { windowId: target.windowId } : {}),
    handoffEpoch: target.handoffEpoch,
    ...packet,
  };
  await client.request(Methods.DEVICE_INPUT, params, INPUT_TIMEOUT_MS);
}

/** Undefined for input, which has no result to show. */
async function sendAction(
  client: GatewayClient,
  target: StreamTarget,
  session: DeviceControlSession | null,
  chosen: DeviceAction,
  painted: PaintedFrame | undefined,
): Promise<DeviceToolsHostResult | undefined> {
  if (chosen.via === 'ui') {
    const params: DeviceToolsUiParams = {
      ...target,
      ...(session ? { controlId: session.controlId } : {}),
      action: chosen.action,
    };
    return client.request(Methods.DEVICE_TOOLS_UI, params, TOOL_TIMEOUT_MS);
  }
  if (!session) throw new Error('Take control first.');
  if (chosen.via === 'host') {
    const params: DeviceToolsHostParams = { controlId: session.controlId, action: chosen.action };
    return client.request(Methods.DEVICE_TOOLS_HOST, params, HOST_TOOL_TIMEOUT_MS);
  }
  if (!painted) throw new Error('Typing needs live video: each key names the frame you see.');
  await sendInput(client, session, inputPacket(painted, chosen.event));
}

async function sendRelease(client: GatewayClient, controlId: string): Promise<void> {
  const params: DeviceControlReleaseParams = { controlId };
  await client.request(Methods.DEVICE_CONTROL_RELEASE, params);
}

const BOOT: DeviceAction = { via: 'host', action: { tool: 'boot' } };

/** Without `consent` to stop a run, the gateway refuses instead of stopping one. */
function sendTakeOver(
  client: GatewayClient,
  target: StreamTarget,
  reason: string,
  consent: boolean,
): Promise<DeviceControlTakeOverResult> {
  const params: DeviceControlTakeOverParams = {
    ...target,
    reason,
    ...(consent ? {} : { expectIdle: true }),
  };
  return client.request(Methods.DEVICE_CONTROL_TAKE_OVER, params, TAKE_OVER_TIMEOUT_MS);
}

/** The session, as a value to render and as a ref for work that outlives a render. */
function useHeldSession() {
  const [session, setSession] = useState<DeviceControlSession | null>(null);
  const held = useRef<DeviceControlSession | null>(null);
  const hold = useCallback((next: DeviceControlSession | null) => {
    held.current = next;
    setSession(next);
  }, []);
  return { session, held, hold };
}

const RUN_PAUSED = 'The run that used it is paused. Its device proofs need a full replay.';

const unconfirmedRelease = (error: unknown) =>
  `Release not confirmed (${errorText(error)}). The gateway ends control when this connection closes.`;

/** Calls back when the gateway ends the session that is held at that moment. */
function watchEnding(
  client: GatewayClient,
  held: { readonly current: DeviceControlSession | null },
  ended: (by: DeviceControlChangedPayload['endedBy']) => void,
): () => void {
  return client.subscribe(Events.DEVICE_CONTROL_CHANGED, (payload) => {
    const change = payload as DeviceControlChangedPayload;
    if (change.held || change.physicalId !== held.current?.target.physicalId) return;
    ended(change.endedBy);
  });
}

/** Reports the outcome only while the visit that started the work is still on screen. */
async function whileCurrent(
  visit: { readonly current: object },
  work: () => Promise<void>,
  failed: (error: unknown) => void,
  done: () => void,
): Promise<void> {
  const started = visit.current;
  try {
    await work();
  } catch (error) {
    if (visit.current === started) failed(error);
  } finally {
    if (visit.current === started) done();
  }
}

/**
 * Control of one device, held only while `client` is set. Losing it (background, blur, another
 * device, unmount) releases control. The gateway also releases when this client's socket closes,
 * which is what happens first when the app goes to the background.
 */
export function useDeviceControl(client: GatewayClient | null, target: StreamTarget | undefined) {
  const slotId = target?.slotId;
  const resourceId = target?.resourceId;
  const { session, held, hold } = useHeldSession();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [inUse, setInUse] = useState(false);
  const [image, setImage] = useState<DeviceToolResult['image']>();
  const current = useRef({});

  const refused = useCallback(
    (error: unknown) => {
      if (errorCode(error) === SESSION_OVER) hold(null);
      if (errorCode(error) === DEVICE_IN_USE) setInUse(true);
      setNotice(controlRefusalText(error));
    },
    [hold],
  );

  /** Release with nobody at the controls any more. */
  const leave = useCallback((from: GatewayClient, controlId: string) => {
    sendRelease(from, controlId).catch((error: unknown) => setNotice(unconfirmedRelease(error)));
  }, []);

  useEffect(() => {
    const visit = {};
    current.current = visit;
    setNotice(null);
    setImage(undefined);
    setInUse(false);
    setBusy(false);
    if (!client || !slotId || !resourceId) return;
    const unsubscribe = watchEnding(client, held, (endedBy) => {
      hold(null);
      if (endedBy) setNotice(ENDED_BY[endedBy]);
    });
    return () => {
      current.current = {};
      unsubscribe();
      if (held.current) leave(client, held.current.controlId);
      hold(null);
    };
  }, [client, slotId, resourceId, held, hold, leave]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    await whileCurrent(current, work, refused, () => setBusy(false));
  };

  /** Runs one action and shows what came of it, unless the visit ended meanwhile. */
  const perform = async (
    from: GatewayClient,
    on: StreamTarget,
    chosen: DeviceAction,
    painted: PaintedFrame | undefined,
  ) => {
    const visit = current.current;
    const result = await sendAction(from, on, held.current, chosen, painted);
    if (!result || current.current !== visit) return;
    // A boot or an install can change the session's input and epoch.
    if (result.session && result.session.controlId === held.current?.controlId)
      hold(result.session);
    setImage(result.image);
    setNotice(result.detail ?? (result.ok ? null : 'The tool failed without a reason.'));
  };

  const takeOver = (reason: string, consent: boolean, boot = false) =>
    run(async () => {
      if (!client || !slotId || !resourceId) return;
      const visit = current.current;
      const on = { slotId, resourceId };
      const result = await sendTakeOver(client, on, reason, consent);
      // The operator left while the run was being stopped: nobody is here to hold the device.
      if (current.current !== visit) {
        leave(client, result.session.controlId);
        return;
      }
      hold(result.session);
      setInUse(false);
      if (result.quiescedRunId) setNotice(RUN_PAUSED);
      if (!boot) return;
      setNotice('Booting the simulator…');
      await perform(client, on, BOOT, undefined);
    });

  const release = () =>
    run(async () => {
      if (!client || !held.current) return;
      await sendRelease(client, held.current.controlId);
      hold(null);
    });

  const gesture = useMemo(
    () =>
      new DeviceGesture(async (packet) => {
        if (client && held.current) await sendInput(client, held.current, packet);
      }, refused),
    [client, held, refused],
  );

  const runTool = (chosen: DeviceAction, painted: PaintedFrame | undefined) =>
    run(async () => {
      if (client && slotId && resourceId)
        await perform(client, { slotId, resourceId }, chosen, painted);
    });

  /** Starts a simulator that is already under control: one whose run was stopped first. */
  const boot = () => runTool(BOOT, undefined);

  return {
    session,
    busy,
    inUse,
    notice,
    image,
    gesture,
    takeOver,
    boot,
    release,
    runTool,
    closeImage: () => setImage(undefined),
  };
}

export type DeviceControl = ReturnType<typeof useDeviceControl>;
