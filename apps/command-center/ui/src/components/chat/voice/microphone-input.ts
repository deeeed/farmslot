// Which microphone this browser records with, and the ones it can choose from.
import { safeLsGet, safeLsSet } from '../../../utils/storage.js';

const MICROPHONE_KEY = 'farmslot.cc.voiceMicrophone';

/** Chrome lists the system's own choices as devices too; `System default` stands for them. */
const SYSTEM_DEVICE_IDS: ReadonlySet<string> = new Set(['', 'default', 'communications']);

export interface Microphone {
  deviceId: string;
  label: string;
}

export interface MicrophoneList {
  microphones: readonly Microphone[];
  /** False until the browser lets this page use the microphone: before that it names none. */
  named: boolean;
}

/** The part of `navigator.mediaDevices` that lists microphones. */
export interface MicrophoneDevices {
  enumerateDevices(): Promise<readonly { kind: string; deviceId: string; label: string }[]>;
  addEventListener(type: 'devicechange', listener: () => void): void;
  removeEventListener(type: 'devicechange', listener: () => void): void;
}

/** The chosen device, or `''` for the system default. */
export function readMicrophoneChoice(): string {
  return safeLsGet(MICROPHONE_KEY) ?? '';
}

/** False when this browser keeps no storage, so the choice would be lost. */
export function saveMicrophoneChoice(deviceId: string): boolean {
  return safeLsSet(MICROPHONE_KEY, deviceId);
}

export async function listMicrophones(devices: MicrophoneDevices): Promise<MicrophoneList> {
  const inputs = (await devices.enumerateDevices()).filter(({ kind }) => kind === 'audioinput');
  return {
    named: inputs.every(({ label }) => label !== ''),
    microphones: inputs
      .filter(({ deviceId }) => !SYSTEM_DEVICE_IDS.has(deviceId))
      .map(({ deviceId, label }, index) => ({
        deviceId,
        label: label || `Microphone ${index + 1}`,
      })),
  };
}

type PermissionWatch = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

async function microphonePermission(): Promise<PermissionWatch | null> {
  try {
    return await navigator.permissions.query({ name: 'microphone' });
  } catch {
    return null; // Not every browser answers for the microphone; `refresh` still reads the names.
  }
}

/**
 * Lists the microphones now, when one comes or goes, and when the microphone is allowed or blocked,
 * which shows or hides their names.
 */
export function watchMicrophones(
  {
    onList,
    onError,
  }: { onList: (list: MicrophoneList) => void; onError: (cause: unknown) => void },
  devices: MicrophoneDevices,
  permission: () => Promise<PermissionWatch | null> = microphonePermission,
): { refresh: () => Promise<void>; stop: () => void } {
  let latest = 0;
  let stopped = false;
  let watched: PermissionWatch | null = null;
  const refresh = async () => {
    const read = ++latest;
    try {
      const list = await listMicrophones(devices);
      if (!stopped && read === latest) onList(list);
    } catch (cause) {
      if (!stopped && read === latest) onError(cause);
    }
  };
  const changed = () => void refresh();
  devices.addEventListener('devicechange', changed);
  void permission().then((status) => {
    if (stopped || !status) return;
    watched = status;
    watched.addEventListener('change', changed);
    changed(); // It may have changed while the browser answered.
  });
  changed();
  return {
    refresh,
    stop() {
      stopped = true;
      devices.removeEventListener('devicechange', changed);
      watched?.removeEventListener('change', changed);
    },
  };
}
