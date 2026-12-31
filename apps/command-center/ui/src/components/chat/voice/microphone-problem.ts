// Why the microphone did not open, and what the user can do about it.
import { isDesktopClient } from '../../../desktop-connection.js';

export type MicrophoneProblemKind =
  | 'insecure'
  | 'unsupported'
  | 'site-blocked'
  | 'dismissed'
  | 'system-blocked'
  | 'desktop-outdated'
  | 'missing'
  | 'busy'
  | 'engine-unavailable'
  | 'unknown';

export interface MicrophoneProblem {
  kind: MicrophoneProblemKind;
  message: string;
  /** Farmslot Desktop can open the macOS settings where access is given. */
  opensSettings?: boolean;
}

export interface MicrophoneSurroundings {
  secure: boolean;
  origin: string;
  desktop: boolean;
  mac: boolean;
  /** What macOS says of Farmslot Desktop; undefined in builds that cannot tell. */
  systemAccess?: string;
  /** What the browser has stored for this site. */
  sitePermission?: PermissionState;
}

/** On device was chosen, so the gateway may not be used without asking. */
export const ENGINE_UNAVAILABLE: MicrophoneProblem = {
  kind: 'engine-unavailable',
  message:
    'On device is chosen for voice dictation, and it does not run here. Choose Gateway in Settings → Chat composer to send recordings there.',
};

/** Neither engine runs, and the user made no choice that explains it. */
export const VOICE_UNAVAILABLE: MicrophoneProblem = {
  kind: 'engine-unavailable',
  message:
    'Voice dictation needs a gateway with a speech service, or a browser that can run the on-device model over HTTPS. Neither is available here.',
};

const SYSTEM_SETTINGS = 'System Settings → Privacy & Security → Microphone';

const nameOf = (cause: unknown) => (cause instanceof Error ? cause.name : '');

/** Chrome names a system block only in its message; its stored site permission stays `granted`. */
const blockedBySystem = (cause: unknown, { sitePermission }: MicrophoneSurroundings) =>
  sitePermission === 'granted' || (cause instanceof Error && /by system/i.test(cause.message));

function denied(cause: unknown, around: MicrophoneSurroundings): MicrophoneProblem {
  if (around.desktop) {
    if (around.systemAccess === undefined)
      return {
        kind: 'desktop-outdated',
        message: 'This version of Farmslot Desktop has no microphone access. Update the app.',
      };
    if (around.systemAccess === 'granted')
      return {
        kind: 'unknown',
        message: 'Farmslot Desktop could not open the microphone. Restart the app, then try again.',
      };
    return {
      kind: 'system-blocked',
      opensSettings: true,
      message: `macOS blocks the microphone for Farmslot. Turn it on in ${SYSTEM_SETTINGS}, then try again. macOS may ask to reopen Farmslot.`,
    };
  }
  if (blockedBySystem(cause, around))
    return {
      kind: 'system-blocked',
      message: around.mac
        ? `macOS blocks the microphone for this browser. Turn it on in ${SYSTEM_SETTINGS}, then restart the browser.`
        : 'Your system blocks the microphone for this browser. Allow it in the system privacy settings, then try again.',
    };
  if (around.sitePermission === 'prompt')
    return {
      kind: 'dismissed',
      message: 'The microphone request was closed. Try again and choose Allow.',
    };
  return {
    kind: 'site-blocked',
    message: `The microphone is blocked for ${around.origin}. Allow it in the site settings beside the address, then try again.`,
  };
}

/** `cause` is what `getUserMedia` threw, or null when the page has no microphone API at all. */
export function diagnoseMicrophone(
  cause: unknown,
  around: MicrophoneSurroundings,
): MicrophoneProblem {
  if (!around.secure)
    return {
      kind: 'insecure',
      message: `Browsers allow the microphone only on HTTPS or localhost, and this page is ${around.origin}. Open it over HTTPS.`,
    };
  switch (nameOf(cause)) {
    case '':
      return { kind: 'unsupported', message: 'This browser cannot record audio.' };
    case 'NotAllowedError':
    case 'SecurityError':
      return denied(cause, around);
    case 'NotFoundError':
    case 'OverconstrainedError':
      return { kind: 'missing', message: 'No microphone was found. Connect one, then try again.' };
    case 'NotReadableError':
    case 'AbortError':
      return {
        kind: 'busy',
        message:
          'The microphone could not start. Another app may be using it: close that app, then try again.',
      };
    default:
      return {
        kind: 'unknown',
        message: `Could not open the microphone: ${cause instanceof Error ? cause.message : String(cause)}`,
      };
  }
}

async function storedPermission(): Promise<PermissionState | undefined> {
  try {
    return (await navigator.permissions.query({ name: 'microphone' })).state;
  } catch {
    return undefined; // Not every browser answers for the microphone.
  }
}

export async function readMicrophoneSurroundings(): Promise<MicrophoneSurroundings> {
  const desktop = isDesktopClient();
  return {
    secure: globalThis.isSecureContext === true,
    origin: globalThis.location?.origin ?? '',
    desktop,
    mac: /mac/i.test(navigator.userAgent),
    systemAccess: desktop ? await window.farmslotDesktop?.microphoneAccess?.() : undefined,
    sitePermission: desktop ? undefined : await storedPermission(),
  };
}

export function openMicrophoneSettings(): void {
  void window.farmslotDesktop?.openMicrophoneSettings?.();
}
