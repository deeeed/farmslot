import {
  DEVICE_INPUT_TEXT_MAX,
  DEVICE_PERMISSION_SERVICES,
  type DeviceHostToolAction,
  type DeviceInputEvent,
  type DeviceNamedKey,
  type DeviceUiToolAction,
  type FleetDevice,
} from '@farmslot/protocol';

export type DeviceAction =
  | { via: 'ui'; action: DeviceUiToolAction }
  | { via: 'host'; action: DeviceHostToolAction }
  | { via: 'input'; event: DeviceInputEvent };

export interface DeviceToolButton {
  label: string;
  run: DeviceAction;
  /** Asked before running; set when the device or its apps stop. */
  confirm?: string;
}

const ui = (label: string, action: DeviceUiToolAction): DeviceToolButton => ({
  label,
  run: { via: 'ui', action },
});
const key = (label: string, name: DeviceNamedKey): DeviceToolButton => ({
  label,
  run: { via: 'input', event: { type: 'key', key: name } },
});

/** The one tool the gateway runs without control. */
export const SCREENSHOT_BUTTON = ui('Screenshot', { tool: 'screenshot' });

export function deviceButtons(platform: FleetDevice['platform']): DeviceToolButton[] {
  return [
    key('Home', 'home'),
    ...(platform === 'android' ? [key('Back', 'back'), key('Recents', 'app-switch')] : []),
    key('Lock', 'lock'),
    key('Enter', 'enter'),
    key('Delete', 'backspace'),
    ui('Dark', { tool: 'dark-mode', enabled: true }),
    ui('Light', { tool: 'dark-mode', enabled: false }),
    ui('Portrait', { tool: 'rotate', orientation: 'portrait' }),
    ui('Landscape', { tool: 'rotate', orientation: 'landscape-left' }),
    ui('Shake', { tool: 'shake' }),
    { label: 'Boot', run: { via: 'host', action: { tool: 'boot' } } },
    {
      label: 'Shut down',
      run: { via: 'host', action: { tool: 'shutdown' } },
      confirm: 'Shut this device down? Every app on it stops.',
    },
  ];
}

export interface DeviceToolForm {
  id: string;
  label: string;
  fields: readonly { name: string; placeholder: string; maxLength?: number }[];
  /** Throws with a message for the operator when a value is not usable. */
  build(values: Readonly<Record<string, string>>): DeviceAction;
}

function required(values: Readonly<Record<string, string>>, name: string, label: string): string {
  const value = values[name]?.trim();
  if (!value) throw new Error(`Enter ${label}.`);
  return value;
}

function degrees(value: string, limit: number, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > limit)
    throw new Error(`${label} must be between -${limit} and ${limit}.`);
  return parsed;
}

function permission(op: 'grant' | 'revoke'): DeviceToolForm {
  return {
    id: op,
    label: op === 'grant' ? 'Grant permission' : 'Revoke permission',
    fields: [
      { name: 'service', placeholder: DEVICE_PERMISSION_SERVICES.join(', ') },
      { name: 'appId', placeholder: 'App id, e.g. com.example.app' },
    ],
    build(values) {
      const wanted = required(values, 'service', 'a permission');
      const service = DEVICE_PERMISSION_SERVICES.find((name) => name === wanted);
      if (!service) throw new Error(`Use one of: ${DEVICE_PERMISSION_SERVICES.join(', ')}.`);
      const appId = required(values, 'appId', 'an app id');
      return { via: 'ui', action: { tool: 'permissions', op, service, appId } };
    },
  };
}

/** Values live only in the open form: a deep link can carry a secret. */
export const DEVICE_TOOL_FORMS: readonly DeviceToolForm[] = [
  {
    id: 'text',
    label: 'Type text',
    fields: [{ name: 'text', placeholder: 'Text to type', maxLength: DEVICE_INPUT_TEXT_MAX }],
    build(values) {
      // Spaces are text too, so this value is not trimmed.
      if (!values.text) throw new Error('Enter some text.');
      return { via: 'input', event: { type: 'text', text: values.text } };
    },
  },
  {
    id: 'deep-link',
    label: 'Open link',
    fields: [{ name: 'url', placeholder: 'scheme://path' }],
    build: (values) => ({
      via: 'ui',
      action: { tool: 'deep-link', url: required(values, 'url', 'a link') },
    }),
  },
  {
    id: 'location',
    label: 'Set location',
    fields: [
      { name: 'lat', placeholder: 'Latitude' },
      { name: 'lon', placeholder: 'Longitude' },
    ],
    build: (values) => ({
      via: 'ui',
      action: {
        tool: 'mock-location',
        lat: degrees(required(values, 'lat', 'a latitude'), 90, 'Latitude'),
        lon: degrees(required(values, 'lon', 'a longitude'), 180, 'Longitude'),
      },
    }),
  },
  permission('grant'),
  permission('revoke'),
  {
    id: 'install',
    label: 'Install build',
    fields: [
      { name: 'path', placeholder: 'Absolute path on the device’s host' },
      { name: 'sha256', placeholder: 'SHA-256 (needed for a shared device)' },
    ],
    build(values) {
      const path = required(values, 'path', 'a build path');
      const sha256 = values.sha256?.trim().toLowerCase();
      if (sha256 && !/^[0-9a-f]{64}$/.test(sha256))
        throw new Error('SHA-256 is 64 hexadecimal characters.');
      return {
        via: 'host',
        action: { tool: 'install-build', path, ...(sha256 ? { sha256 } : {}) },
      };
    },
  },
];
