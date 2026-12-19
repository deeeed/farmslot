// device-rpc.ts — gateway → node device RPCs (NODE_DEVICE_METHODS). Params are validated here;
// a DeviceControlRefusal reaches the gateway with its code and a `CODE: text` message.

import {
  type DeviceIdentity,
  NODE_DEVICE_METHODS,
  type NodeDeviceToolParams,
} from '@farmslot/protocol';

import { sendDeviceInput, startDeviceControl, stopDeviceControl } from './device-control.js';
import { runDeviceTool } from './device-tools.js';
export { stopAllDeviceControl } from './device-control.js';

type Params = Record<string, unknown>;

const IDENTITY_GRAMMAR: Record<DeviceIdentity['key'], RegExp> = {
  udid: /^[0-9A-F-]{36}$/i,
  simulator: /^[^-\p{Cc}][^\p{Cc}]{0,199}$/u,
  // No leading dash: the value follows `adb -s`.
  adb_serial: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,
};

function text(params: Params, key: string): string {
  const value = params[key];
  if (typeof value === 'string' && value) return value;
  throw new Error(`Missing required string param: ${key}`);
}

function generation(params: Params, key: string): number {
  const value = params[key];
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  throw new Error(`Missing required integer param: ${key}`);
}

function parseDevice(params: Params): Pick<NodeDeviceToolParams, 'platform' | 'identity'> {
  const { platform } = params;
  if (platform !== 'ios' && platform !== 'android') throw new Error('Unknown device platform');
  const { key, value } = (params.identity ?? {}) as Partial<DeviceIdentity>;
  const grammar = key && Object.hasOwn(IDENTITY_GRAMMAR, key) ? IDENTITY_GRAMMAR[key] : undefined;
  if (!key || typeof value !== 'string' || !grammar?.test(value)) {
    throw new Error('Invalid device identity');
  }
  return { platform, identity: { key, value } };
}

function parseAction(params: Params): NodeDeviceToolParams['action'] {
  const action = params.action as NodeDeviceToolParams['action'] | undefined;
  if (typeof action !== 'object' || action === null) throw new Error('Missing device tool action');
  return action;
}

export async function handleDeviceRpc(method: string, params: Params): Promise<unknown> {
  switch (method) {
    case NODE_DEVICE_METHODS.start:
      return startDeviceControl({ controlId: text(params, 'controlId'), ...parseDevice(params) });
    case NODE_DEVICE_METHODS.input:
      await sendDeviceInput({
        controlId: text(params, 'controlId'),
        captureGeneration: generation(params, 'captureGeneration'),
        geometryGeneration: generation(params, 'geometryGeneration'),
        event: params.event,
      });
      return { ok: true };
    case NODE_DEVICE_METHODS.stop:
      await stopDeviceControl(text(params, 'controlId'));
      return { ok: true };
    case NODE_DEVICE_METHODS.tool:
      return runDeviceTool({ ...parseDevice(params), action: parseAction(params) });
    default:
      throw new Error(`Unknown device method: ${method}`);
  }
}
