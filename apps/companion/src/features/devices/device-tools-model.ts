import {
  deepLinkAction,
  DEVICE_INPUT_TEXT_MAX,
  DEVICE_PERMISSION_SERVICES,
  type DeviceHostToolAction,
  type DeviceInputEvent,
  type DeviceNamedKey,
  type DeviceUiToolAction,
  type FleetDevice,
  installBuildAction,
  locationAction,
  permissionAction,
  type ToolActionResult,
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
  build(values: Readonly<Record<string, string>>, mustPin: boolean): DeviceAction;
}

function unwrap<T>(result: ToolActionResult<T>): T {
  if ('action' in result) return result.action;
  throw new Error(result.problem);
}

function permission(op: 'grant' | 'revoke'): DeviceToolForm {
  return {
    id: op,
    label: op === 'grant' ? 'Grant permission' : 'Revoke permission',
    fields: [
      { name: 'service', placeholder: DEVICE_PERMISSION_SERVICES.join(', ') },
      { name: 'appId', placeholder: 'App id, e.g. com.example.app' },
    ],
    build: (values) => ({
      via: 'ui',
      action: unwrap(permissionAction(op, values.service ?? '', values.appId ?? '')),
    }),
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
      action: unwrap(deepLinkAction(values.url ?? '')),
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
      action: unwrap(locationAction(values.lat ?? '', values.lon ?? '')),
    }),
  },
  permission('grant'),
  permission('revoke'),
  {
    id: 'install',
    label: 'Install build',
    fields: [
      { name: 'path', placeholder: 'Absolute path on the device’s host' },
      { name: 'sha256', placeholder: 'SHA-256 (needed for a shared or unmanaged device)' },
    ],
    build: (values, mustPin) => ({
      via: 'host',
      action: unwrap(installBuildAction(values.path ?? '', values.sha256 ?? '', mustPin)),
    }),
  },
];
