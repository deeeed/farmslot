import { type EventSubscription, requireOptionalNativeModule } from 'expo-modules-core';

export interface SharedFileItem {
  uri: string;
  filename: string;
  mimeType?: string;
  byteLength: number;
}

export interface SharedPayload {
  id: string;
  action: string;
  text?: string;
  subject?: string;
  authorityEpoch?: string;
  files: SharedFileItem[];
  skippedCount?: number;
  skippedReason?: string;
  receivedAtMs: number;
}

export interface ShareIntakeSubscription {
  remove: () => void;
}

interface FarmslotShareIntakeNativeModule {
  consumePendingShares(): Promise<SharedPayload[]>;
  acknowledgeShare?(shareId: string): Promise<void>;
  setActiveAuthorityEpoch?(epoch: string | null): void;
  addListener?(
    eventName: 'onShareReceived',
    listener: (payload: SharedPayload) => void,
  ): EventSubscription;
}

function getNativeModule(): FarmslotShareIntakeNativeModule | null {
  try {
    return requireOptionalNativeModule<FarmslotShareIntakeNativeModule>('FarmslotShareIntake');
  } catch {
    return null;
  }
}

export function isShareIntakeAvailable(): boolean {
  return getNativeModule() !== null;
}

export function setActiveShareIntakeAuthority(epoch: string | null): void {
  const nativeModule = getNativeModule();
  if (!nativeModule || typeof nativeModule.setActiveAuthorityEpoch !== 'function') {
    return;
  }
  try {
    nativeModule.setActiveAuthorityEpoch(epoch);
  } catch {
    // Best-effort authority binding on older binaries.
  }
}

export async function consumePendingShares(): Promise<SharedPayload[]> {
  const nativeModule = getNativeModule();
  if (!nativeModule || typeof nativeModule.consumePendingShares !== 'function') {
    return [];
  }
  const payloads = await nativeModule.consumePendingShares();
  return Array.isArray(payloads) ? payloads : [];
}

export function addShareReceivedListener(
  listener: (payload: SharedPayload) => void,
): ShareIntakeSubscription {
  const nativeModule = getNativeModule();
  if (!nativeModule || typeof nativeModule.addListener !== 'function') {
    return { remove: () => {} };
  }
  const subscription = nativeModule.addListener('onShareReceived', (payload) => {
    if (payload?.id && typeof nativeModule.acknowledgeShare === 'function') {
      void nativeModule.acknowledgeShare(payload.id).catch(() => {});
    }
    listener(payload);
  });
  return {
    remove: () => subscription.remove(),
  };
}
