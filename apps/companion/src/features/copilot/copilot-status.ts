import type { CopilotRuntimeSession } from '@farmslot/protocol';

export interface CopilotLiveStatusPill {
  tone: 'warn' | 'error';
  text: string;
}

/** Co-Pilot's status line. Offline with nothing saved, it stays empty: the banner says why. */
export function copilotStatusLine(
  runtime: Pick<CopilotRuntimeSession, 'status'> | null,
  connected: boolean,
  loading: boolean,
): string {
  if (runtime) return `Co-Pilot is ${runtime.status}`;
  if (!connected) return '';
  return loading ? 'Finding Co-Pilot…' : 'Co-Pilot unavailable';
}

export function copilotLiveStatusPill(
  runtime: Pick<
    CopilotRuntimeSession,
    | 'status'
    | 'autostart'
    | 'unavailablePolicy'
    | 'terminalReason'
    | 'activeFallback'
    | 'providerStatus'
  > | null,
): CopilotLiveStatusPill | null {
  if (!runtime) return null;
  if ((runtime.status === 'running' || runtime.status === 'starting') && runtime.activeFallback) {
    return {
      tone: 'warn',
      text: `Fallback: ${runtime.activeFallback.runner}/${runtime.activeFallback.model}`,
    };
  }
  const skippedByAutostart =
    runtime.status === 'stopped' &&
    runtime.autostart === true &&
    runtime.providerStatus?.reachable === false &&
    (runtime.terminalReason?.startsWith('provider-unavailable:') ||
      (runtime.unavailablePolicy === 'skip' && !runtime.terminalReason));
  if (skippedByAutostart) {
    const reason = runtime.providerStatus?.reason?.trim() || 'provider offline';
    return {
      tone: 'error',
      text: `Skipped · ${reason}`,
    };
  }
  if (
    (runtime.status === 'failed' || runtime.status === 'reconnecting') &&
    runtime.providerStatus?.reachable === false
  ) {
    const reason = runtime.providerStatus.reason?.trim() || 'provider offline';
    return {
      tone: 'warn',
      text: `Provider offline · ${reason}`,
    };
  }
  return null;
}
