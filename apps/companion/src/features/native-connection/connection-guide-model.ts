import type { WorkspaceAccess } from '../../lib/workspace-access';

export type ConnectionTone = 'idle' | 'busy' | 'ok' | 'warn';

export interface ConnectionSummaryInput {
  status: string;
  access: WorkspaceAccess;
  busy: boolean;
  profileName: string | null;
}

/** The connection state in words, for the pill at the top of the connection screen. */
export function connectionSummary({ status, access, busy, profileName }: ConnectionSummaryInput): {
  label: string;
  tone: ConnectionTone;
} {
  if (busy) return { label: 'Connecting…', tone: 'busy' };
  if (status === 'connected') {
    return access === 'none'
      ? { label: 'Connected, but this account has no workspace access', tone: 'warn' }
      : { label: `Connected to ${profileName ?? 'gateway'}`, tone: 'ok' };
  }
  if (!profileName) return { label: 'Not connected yet', tone: 'idle' };
  if (status === 'connecting') return { label: 'Connecting…', tone: 'busy' };
  return { label: `Not connected to ${profileName}`, tone: 'warn' };
}

export function canOpenWorkspace(status: string, access: WorkspaceAccess): boolean {
  return status === 'connected' && access !== 'none';
}

export interface PairedGatewayState {
  activeProfileId: string | null;
  status: string;
  access: WorkspaceAccess;
}

/**
 * What to do about a gateway that was just paired: open its workspace once it grants access, keep
 * waiting for that, or drop the plan because another gateway was chosen meanwhile.
 */
export function pairedGatewayStep(
  pairedProfileId: string,
  { activeProfileId, status, access }: PairedGatewayState,
): 'open' | 'wait' | 'drop' {
  if (activeProfileId !== pairedProfileId) return 'drop';
  return canOpenWorkspace(status, access) ? 'open' : 'wait';
}

const LOOPBACK = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/i;

/** What to fix in a typed gateway URL, or null when it can be tried. */
export function gatewayUrlProblem(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return 'Enter the address of your gateway.';
  if (/^https?:\/\//i.test(trimmed))
    return `Use ${/^https/i.test(trimmed) ? 'wss' : 'ws'}:// instead of ${trimmed.split(':')[0]}://.`;
  if (!/^wss?:\/\//i.test(trimmed)) return 'Start the address with ws:// or wss://.';
  try {
    return new URL(trimmed).hostname ? null : 'Add the host name or IP address of your gateway.';
  } catch {
    // `new URL` throws only for text that is not a URL.
    return 'This address is not complete. Example: ws://192.168.1.20:7777/ws';
  }
}

/** A phone's own loopback is almost never the gateway; simulators and `adb reverse` still use it. */
export function isLoopbackGatewayUrl(url: string): boolean {
  try {
    return LOOPBACK.test(new URL(url.trim()).hostname);
  } catch {
    // An unfinished address is reported by gatewayUrlProblem.
    return false;
  }
}

export interface ConnectionTestReport {
  tone: 'ok' | 'fail';
  message: string;
}

// The answers to a test without credentials. Any other refusal, such as a rate limit, is shown as is.
const SIGN_IN_WANTED = new Set(['AUTH_REQUIRED', 'AUTH_FAILED', 'AUTH_PERSON_SESSION_REQUIRED']);

/**
 * Explains a failed test. An error with a code is the gateway's own answer, so the address works;
 * one without a code means nothing usable answered there.
 */
export function connectionTestFailure(url: string, error: unknown): ConnectionTestReport {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && SIGN_IN_WANTED.has(code))
    return { tone: 'ok', message: 'Gateway found. Sign in below to connect.' };
  if (typeof code === 'string' && error instanceof Error)
    return { tone: 'fail', message: `The gateway refused the test: ${error.message}` };
  return {
    tone: 'fail',
    message: isLoopbackGatewayUrl(url)
      ? 'No gateway answered. On a phone, localhost is the phone itself: use the address of the machine that runs the gateway.'
      : 'No gateway answered. Check that it is running and that this phone is on the same Wi-Fi or Tailscale network.',
  };
}
