// What the device tools drawer holds while an operator types. The actions it may send are decided
// in `@farmslot/protocol`, for every client.
import type { DEVICE_PERMISSION_SERVICES, DeviceOrientation } from '@farmslot/protocol';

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
