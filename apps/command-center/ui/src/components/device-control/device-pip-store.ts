// The one floating device window of this tab. It hangs off <body>, not off a route, so it stays
// up while the operator moves from the session inspector to the chat composer. It is transient:
// never in the URL, and gone after a reload or a sign-out.
import type { DevicePip } from './device-pip.js';

let element: DevicePip | null = null;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

export const devicePip = {
  get deviceId(): string {
    return element?.deviceId ?? '';
  },
  async open(deviceId: string): Promise<void> {
    await import('./device-pip.js');
    element ??= document.createElement('device-pip');
    element.deviceId = deviceId;
    if (!element.isConnected) document.body.append(element);
    notify();
  },
  close(): void {
    element?.remove();
    element = null;
    notify();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
