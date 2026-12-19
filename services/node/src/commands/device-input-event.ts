// Validates one gateway-supplied input event before it reaches a device.

import {
  DEVICE_INPUT_TEXT_MAX,
  DEVICE_NAMED_KEYS,
  DeviceControlRefusal,
  type DeviceInputEvent,
  type DeviceTouchPhase,
} from '@farmslot/protocol';

const PHASES: readonly DeviceTouchPhase[] = ['down', 'move', 'up', 'cancel'];
/** scrcpy tracks ten pointers; clients number their fingers from 0. */
const MAX_POINTER_ID = 9;

const invalid = (message: string) => new DeviceControlRefusal('INPUT_INVALID', message);

function fraction(value: unknown, name: string): number {
  if (typeof value === 'number' && value >= 0 && value < 1) return value;
  throw invalid(`${name} must be a fraction in [0, 1).`);
}

function finite(value: unknown, name: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw invalid(`${name} must be a finite number.`);
}

export function parseDeviceInputEvent(value: unknown): DeviceInputEvent {
  if (typeof value !== 'object' || value === null) throw invalid('an event object is required.');
  const event = value as Record<string, unknown>;
  switch (event.type) {
    case 'touch': {
      const phase = PHASES.find((known) => known === event.phase);
      if (!phase) throw invalid('unknown touch phase.');
      const pointerId = finite(event.pointerId, 'pointerId');
      if (!Number.isInteger(pointerId) || pointerId < 0 || pointerId > MAX_POINTER_ID) {
        throw invalid(`pointerId must be an integer from 0 to ${MAX_POINTER_ID}.`);
      }
      return {
        type: 'touch',
        phase,
        pointerId,
        u: fraction(event.u, 'u'),
        v: fraction(event.v, 'v'),
      };
    }
    case 'scroll':
      return {
        type: 'scroll',
        u: fraction(event.u, 'u'),
        v: fraction(event.v, 'v'),
        dx: finite(event.dx, 'dx'),
        dy: finite(event.dy, 'dy'),
      };
    case 'key': {
      const key = DEVICE_NAMED_KEYS.find((known) => known === event.key);
      if (!key) throw invalid('unknown key.');
      return { type: 'key', key };
    }
    case 'text': {
      const { text } = event;
      if (typeof text !== 'string' || text.length === 0 || text.length > DEVICE_INPUT_TEXT_MAX) {
        throw invalid(`text must have 1 to ${DEVICE_INPUT_TEXT_MAX} characters.`);
      }
      return { type: 'text', text };
    }
    default:
      throw invalid('unknown event type.');
  }
}
