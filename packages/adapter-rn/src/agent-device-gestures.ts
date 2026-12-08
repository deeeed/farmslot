import path from 'node:path';

import {
  type GestureAction,
  gestureDurationMs,
  gesturePhase,
  gesturePoints,
  gestureSegmentDuration,
  gestureTarget,
  type RecipeActionPhase,
  type UiPoint,
  type UiTransportResult,
} from '@farmslot/recipe-runner';

import type {
  AgentDeviceClientLike,
  AgentDeviceSelection,
  NativeGestureCommandRunner,
} from './agent-device-ui-transport.js';

export type NativeGestureBackendTarget =
  | { platform: 'ios' }
  | {
      platform: 'android';
      commandRunner: NativeGestureCommandRunner;
      tool: string;
      device: string;
    };

const IOS_AGENT_DEVICE_MIN_PAN_DURATION_MS = 16;
const IOS_AGENT_DEVICE_MAX_GESTURE_DURATION_MS = 10_000;

export async function executeNativeGesture(
  client: AgentDeviceClientLike,
  session: string,
  selection: AgentDeviceSelection,
  action: GestureAction,
  node: Record<string, unknown>,
  backendTarget: NativeGestureBackendTarget,
  awaitStability: (timeoutMs: number) => Promise<Record<string, unknown>>,
): Promise<UiTransportResult> {
  const durationMs = gestureDurationMs(node, action);
  const target = gestureTarget(node, action);
  // Fail fast on out-of-range iOS durations before taking a target snapshot or emitting phases.
  if (backendTarget.platform === 'ios') {
    if (action === 'ui.long_press') {
      validateIosAgentDeviceDurationMs('ui.long_press', durationMs, 1);
    } else if (!Array.isArray(node.path) || node.path.length <= 1) {
      validateIosAgentDeviceDurationMs(action, durationMs, IOS_AGENT_DEVICE_MIN_PAN_DURATION_MS);
    }
  }
  const start = await resolveNativeGesturePoint(client, session, selection, target);
  const points = gesturePoints(action, node, start).map(roundPoint);
  if ((action === 'ui.pan' || action === 'ui.drag') && points.length > 2) {
    throw new Error(
      `${selection.platform} ${action} cannot stream a multi-point path. Next: use one path point or delta.`,
    );
  }
  const segmentDurationMs = gestureSegmentDuration(durationMs, points);
  if (backendTarget.platform === 'ios' && action !== 'ui.long_press') {
    validateIosAgentDeviceDurationMs(
      action,
      segmentDurationMs,
      IOS_AGENT_DEVICE_MIN_PAN_DURATION_MS,
    );
  }
  const phases: RecipeActionPhase[] = [];
  let segments = 0;
  const startedAtMs = Date.now();
  phases.push(gesturePhase('start', start, startedAtMs));

  if (backendTarget.platform === 'ios') {
    if (action === 'ui.long_press') {
      await runIosAgentDeviceLongPress(client, session, selection, start, durationMs);
      segments = 1;
      phases.push(gesturePhase('move', start, startedAtMs));
    } else {
      for (let index = 1; index < points.length; index += 1) {
        const from = points[index - 1]!;
        const to = points[index]!;
        await runIosAgentDeviceGestureSegment(
          client,
          session,
          selection,
          action,
          from,
          to,
          segmentDurationMs,
        );
        segments += 1;
        phases.push(gesturePhase('move', to, startedAtMs));
      }
    }
  } else {
    const androidSelection = { platform: 'android' as const, device: backendTarget.device };
    if (action === 'ui.long_press') {
      await runAndroidLongPress(
        backendTarget.commandRunner,
        backendTarget.tool,
        androidSelection,
        start,
        durationMs,
      );
      segments = 1;
      phases.push(gesturePhase('move', start, startedAtMs));
    } else {
      for (let index = 1; index < points.length; index += 1) {
        const from = points[index - 1]!;
        const to = points[index]!;
        await runAndroidSwipe(
          backendTarget.commandRunner,
          backendTarget.tool,
          androidSelection,
          from,
          to,
          segmentDurationMs,
        );
        segments += 1;
        phases.push(gesturePhase('move', to, startedAtMs));
      }
    }
  }

  const end = points.at(-1)!;
  phases.push(gesturePhase('end', end, startedAtMs));
  const timeoutMs =
    typeof node.timeout_ms === 'number' && Number.isFinite(node.timeout_ms) && node.timeout_ms > 0
      ? node.timeout_ms
      : 10_000;
  const stability = node.settle === false ? undefined : await awaitStability(timeoutMs);
  return {
    kind: 'ui-transport-result',
    output: {
      action,
      resolvedStart: start,
      resolvedEnd: end,
      backend: selection.platform === 'ios' ? 'agent-device-xctest' : 'adb-input-swipe',
      segments,
      ...stability,
    },
    phases,
  };
}

export async function resolveGestureTool(
  command: 'adb',
  configuredPath: string | undefined,
  runner: NativeGestureCommandRunner,
): Promise<string> {
  const candidate = configuredPath?.trim() || command;
  if (path.isAbsolute(candidate)) return candidate;
  const result = await runner.execFile('/usr/bin/which', [candidate], { timeoutMs: 5_000 });
  const resolved = result.stdout?.trim();
  if (!resolved || !path.isAbsolute(resolved)) {
    throw new Error(
      `Native gesture execution requires ${command}. Next: install ${command} and ensure it is on PATH.`,
    );
  }
  return resolved;
}

async function resolveNativeGesturePoint(
  client: AgentDeviceClientLike,
  session: string,
  selection: AgentDeviceSelection,
  target: string | UiPoint,
): Promise<UiPoint> {
  if (typeof target !== 'string') return roundPoint(target);
  const snapshot = await client.capture.snapshot({
    ...selection,
    session,
    interactiveOnly: false,
    forceFull: true,
  });
  const match = snapshot.nodes.find((node) => node.identifier === target);
  if (!match?.rect) throw new Error(`Gesture target not found or has no coordinates: ${target}`);
  return roundPoint({
    x: match.rect.x + match.rect.width / 2,
    y: match.rect.y + match.rect.height / 2,
  });
}

function validateIosAgentDeviceDurationMs(
  action: GestureAction,
  durationMs: number,
  minMs: number,
): number {
  const rounded = Math.round(durationMs);
  if (
    !Number.isFinite(durationMs) ||
    rounded < minMs ||
    rounded > IOS_AGENT_DEVICE_MAX_GESTURE_DURATION_MS
  ) {
    const field = action === 'ui.long_press' ? 'hold_ms' : 'duration_ms';
    throw new Error(
      `iOS ${action}.${field} must be between ${minMs} and ${IOS_AGENT_DEVICE_MAX_GESTURE_DURATION_MS} ms; got ${durationMs}.`,
    );
  }
  return rounded;
}

async function runIosAgentDeviceGestureSegment(
  client: AgentDeviceClientLike,
  session: string,
  selection: AgentDeviceSelection,
  action: Exclude<GestureAction, 'ui.long_press'>,
  from: UiPoint,
  to: UiPoint,
  durationMs: number,
): Promise<void> {
  // agent-device >= 0.21 rejects durationMs on swipe; route timed swipes, pans,
  // and drags through synthesized XCTest pan so every gesture works without idb.
  await client.interactions.pan({
    ...selection,
    session,
    x: from.x,
    y: from.y,
    dx: to.x - from.x,
    dy: to.y - from.y,
    durationMs: validateIosAgentDeviceDurationMs(
      action,
      durationMs,
      IOS_AGENT_DEVICE_MIN_PAN_DURATION_MS,
    ),
    responseLevel: 'digest',
  });
}

async function runIosAgentDeviceLongPress(
  client: AgentDeviceClientLike,
  session: string,
  selection: AgentDeviceSelection,
  point: UiPoint,
  durationMs: number,
): Promise<void> {
  if (!client.interactions.longPress) {
    throw new Error(
      'iOS ui.long_press requires an agent-device client with native longPress support.',
    );
  }
  await client.interactions.longPress({
    ...selection,
    session,
    x: point.x,
    y: point.y,
    durationMs: validateIosAgentDeviceDurationMs('ui.long_press', durationMs, 1),
    responseLevel: 'digest',
  });
}

async function runAndroidSwipe(
  runner: NativeGestureCommandRunner,
  tool: string,
  selection: { platform: 'android'; device: string },
  from: UiPoint,
  to: UiPoint,
  durationMs: number,
): Promise<void> {
  await runner.execFile(
    tool,
    [
      '-s',
      selection.device,
      'shell',
      'input',
      'swipe',
      String(from.x),
      String(from.y),
      String(to.x),
      String(to.y),
      String(durationMs),
    ],
    { timeoutMs: durationMs + 10_000 },
  );
}

async function runAndroidLongPress(
  runner: NativeGestureCommandRunner,
  tool: string,
  selection: { platform: 'android'; device: string },
  point: UiPoint,
  durationMs: number,
): Promise<void> {
  await runAndroidSwipe(runner, tool, selection, point, point, durationMs);
}

function roundPoint(point: UiPoint): UiPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}
