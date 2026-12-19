// Pure form → tool action mapping for the device tools drawer (ADR-081 §4.2-4.3).
import {
  DEVICE_PERMISSION_SERVICES,
  type DeviceHostToolAction,
  type DeviceOrientation,
  type DeviceUiToolAction,
} from '@farmslot/protocol';

export interface DeviceToolForm {
  buildPath: string;
  buildSha256: string;
  deepLink: string;
  orientation: DeviceOrientation;
  permissionService: (typeof DEVICE_PERMISSION_SERVICES)[number];
  permissionApp: string;
  latitude: string;
  longitude: string;
}

export const EMPTY_TOOL_FORM: DeviceToolForm = {
  buildPath: '',
  buildSha256: '',
  deepLink: '',
  orientation: 'portrait',
  permissionService: 'camera',
  permissionApp: '',
  latitude: '',
  longitude: '',
};

export const DEVICE_ORIENTATION_LABELS: Readonly<Record<DeviceOrientation, string>> = {
  portrait: 'Portrait',
  'landscape-left': 'Landscape left',
  'landscape-right': 'Landscape right',
  'portrait-upside-down': 'Upside down',
};

/** `problem` is shown to the operator; the gateway and the node validate again. */
export type ToolActionResult<T> = { action: T } | { problem: string };

export function installBuildAction(
  form: DeviceToolForm,
  shared: boolean,
): ToolActionResult<DeviceHostToolAction> {
  const path = form.buildPath.trim();
  const sha256 = form.buildSha256.trim().toLowerCase();
  if (!path.startsWith('/'))
    return { problem: 'Enter the absolute path of the build on the device machine.' };
  if (!sha256 && shared) return { problem: 'A shared device needs the SHA-256 of the build.' };
  if (sha256 && !/^[0-9a-f]{64}$/.test(sha256))
    return { problem: 'The SHA-256 must be 64 hexadecimal characters.' };
  return { action: { tool: 'install-build', path, ...(sha256 ? { sha256 } : {}) } };
}

export function deepLinkAction(form: DeviceToolForm): ToolActionResult<DeviceUiToolAction> {
  const url = form.deepLink.trim();
  return /^[a-z][a-z0-9+.-]*:\S+$/i.test(url)
    ? { action: { tool: 'deep-link', url } }
    : { problem: 'Enter a full link with its scheme, for example myapp://home.' };
}

export function permissionAction(
  form: DeviceToolForm,
  op: 'grant' | 'revoke',
): ToolActionResult<DeviceUiToolAction> {
  const appId = form.permissionApp.trim();
  return /^[a-z][\w-]*(\.[\w-]+)+$/i.test(appId)
    ? { action: { tool: 'permissions', op, service: form.permissionService, appId } }
    : { problem: 'Enter the app id, for example com.example.app.' };
}

function coordinate(text: string, limit: number): number | null {
  const value = text.trim() === '' ? Number.NaN : Number(text);
  return Number.isFinite(value) && Math.abs(value) <= limit ? value : null;
}

export function locationAction(form: DeviceToolForm): ToolActionResult<DeviceUiToolAction> {
  const lat = coordinate(form.latitude, 90);
  const lon = coordinate(form.longitude, 180);
  return lat === null || lon === null
    ? { problem: 'Latitude is -90 to 90 and longitude is -180 to 180.' }
    : { action: { tool: 'mock-location', lat, lon } };
}
