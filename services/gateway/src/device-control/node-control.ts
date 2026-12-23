import {
  DEVICE_CONTROL_REFUSAL_CODES,
  DeviceControlRefusal,
  type DeviceControlRefusalCode,
  deviceControlRefusalDetails,
  type DeviceIdentity,
  type DeviceInputCapability,
  type DeviceInputEvent,
  type DeviceInventoryPlatform,
  NODE_DEVICE_METHODS,
  type NodeDeviceStartResult,
  type NodeDeviceToolParams,
  type NodeDeviceToolResult,
} from '@farmslot/protocol';

import type { ConnectedNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';

/** Starting an input backend can launch idb_companion or scrcpy on the device's machine. */
const START_TIMEOUT_MS = 30_000;
const INPUT_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;
const TOOL_TIMEOUT_MS = 30_000;
const SLOW_TOOL_TIMEOUT_MS: Partial<Record<NodeDeviceToolParams['action']['tool'], number>> = {
  boot: 120_000,
  shutdown: 60_000,
  'digest-build': 120_000,
  'install-build': 180_000,
};

const refusalCode = (value: unknown): DeviceControlRefusalCode | undefined =>
  DEVICE_CONTROL_REFUSAL_CODES.find((code) => code === value);

/** One connection only: a replacement node holds none of this session's fingers or channels. */
async function call(node: ConnectedNode, method: string, params: unknown, timeout: number) {
  try {
    return await sendNodeRequest(node, method, params, { timeout, requireSameConnection: true });
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? refusalCode(error.code) : undefined;
    if (!code || !(error instanceof Error)) throw error;
    const prefix = `${code}: `;
    throw new DeviceControlRefusal(
      code,
      error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message,
      deviceControlRefusalDetails(error),
    );
  }
}

export interface NodeDevice {
  platform: DeviceInventoryPlatform;
  identity: DeviceIdentity;
}

const INPUT_CAPABILITIES: readonly DeviceInputCapability[] = [
  'ready',
  'blocked-oem-security',
  'unverified',
];

function malformed(method: string): Error {
  return new Error(`the node answered ${method} with something else.`);
}

const field = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;

function startReply(value: unknown): NodeDeviceStartResult {
  const inputCapability = INPUT_CAPABILITIES.find((c) => c === field(value, 'inputCapability'));
  const detail = field(value, 'detail');
  if (!inputCapability) throw malformed(NODE_DEVICE_METHODS.start);
  return { inputCapability, ...(typeof detail === 'string' ? { detail } : {}) };
}

/** What a tool returned decides nothing but `ok`; the rest is text and a picture for a person. */
function isToolReply(value: unknown): value is NodeDeviceToolResult {
  const isText = (name: string) => ['string', 'undefined'].includes(typeof field(value, name));
  return typeof field(value, 'ok') === 'boolean' && isText('detail') && isText('sha256');
}

/** A device that is off is still controllable: its tools are how a person boots it. */
export async function startNodeControl(
  node: ConnectedNode,
  controlId: string,
  { platform, identity }: NodeDevice,
): Promise<NodeDeviceStartResult> {
  try {
    return startReply(
      await call(
        node,
        NODE_DEVICE_METHODS.start,
        { controlId, platform, identity },
        START_TIMEOUT_MS,
      ),
    );
  } catch (error) {
    if (error instanceof DeviceControlRefusal && error.code === 'INPUT_UNAVAILABLE') {
      return { inputCapability: 'unverified', detail: error.message };
    }
    throw error;
  }
}

export async function sendNodeInput(
  node: ConnectedNode,
  params: {
    controlId: string;
    captureGeneration: number;
    geometryGeneration: number;
    event: DeviceInputEvent;
  },
): Promise<void> {
  await call(node, NODE_DEVICE_METHODS.input, params, INPUT_TIMEOUT_MS);
}

export async function stopNodeControl(node: ConnectedNode, controlId: string): Promise<void> {
  await call(node, NODE_DEVICE_METHODS.stop, { controlId }, STOP_TIMEOUT_MS);
}

export async function runNodeTool(
  node: ConnectedNode,
  { platform, identity }: NodeDevice,
  action: NodeDeviceToolParams['action'],
): Promise<NodeDeviceToolResult> {
  const reply = await call(
    node,
    NODE_DEVICE_METHODS.tool,
    { platform, identity, action },
    SLOW_TOOL_TIMEOUT_MS[action.tool] ?? TOOL_TIMEOUT_MS,
  );
  if (!isToolReply(reply)) throw malformed(NODE_DEVICE_METHODS.tool);
  return reply;
}
