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
  runtime: Pick<CopilotRuntimeSession, 'status' | 'activeFallback' | 'providerStatus'> | null,
): CopilotLiveStatusPill | null {
  if (!runtime) return null;
  if (runtime.activeFallback) {
    return {
      tone: 'warn',
      text: `Fallback: ${runtime.activeFallback.runner}/${runtime.activeFallback.model}`,
    };
  }
  if (runtime.providerStatus?.reachable === false) {
    const reason = runtime.providerStatus.reason?.trim() || 'provider offline';
    if (runtime.status === 'stopped') {
      return {
        tone: 'error',
        text: `Skipped · ${reason}`,
      };
    }
    return {
      tone: 'warn',
      text: `Provider offline · ${reason}`,
    };
  }
  return null;
}
