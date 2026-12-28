// The rate-limited chat banner, shared by Command Center and Companion.
import type { NativeSessionInfo } from '../rpc/native-session.js';
import type { NativeSessionQuotaStop } from '../rpc/native-session-quota.js';
import type { NativeSessionWatch } from '../rpc/native-session-watches.js';

export interface NativeQuotaBannerModel {
  failedCommandId: string;
  title: string;
  detail: string;
  /** Offer `Resume at reset`. */
  canResume: boolean;
  /** The active watch that `Cancel auto-resume` ends. */
  watchId?: string;
}

/**
 * Whether listing this chat's watches should also ask about its quota: once per finished turn and
 * account, so a repeated render never asks the provider again.
 */
export function nativeQuotaReadKey(
  session:
    | Pick<
        NativeSessionInfo,
        'id' | 'state' | 'workerManaged' | 'lastTurnStartedAt' | 'accountContextId' | 'model'
      >
    | undefined,
): string {
  if (!session || session.workerManaged || session.state !== 'idle' || !session.lastTurnStartedAt)
    return '';
  const { id, lastTurnStartedAt, accountContextId, model } = session;
  return [id, lastTurnStartedAt, accountContextId, model ?? ''].join('\u0000');
}

function clock(iso: string, nowMs: number, locale?: string): string {
  const at = new Date(iso);
  const day = at.toDateString() === new Date(nowMs).toDateString();
  return at.toLocaleString(locale, {
    ...(day ? {} : { month: 'short', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Undefined while the chat is not rate-limited, or once this stop was dismissed. */
export function resolveNativeQuotaBanner(input: {
  stop?: NativeSessionQuotaStop;
  watches: readonly NativeSessionWatch[];
  dismissedCommandId?: string;
  nowMs: number;
  locale?: string;
}): NativeQuotaBannerModel | undefined {
  const { stop, nowMs, locale } = input;
  const watch = input.watches.find(
    ({ state, spec }) => state === 'active' && spec.kind === 'quota',
  );
  const spec = watch?.spec.kind === 'quota' ? watch.spec : undefined;
  const failedCommandId = spec?.failedCommandId ?? stop?.failedCommandId;
  if (!failedCommandId || failedCommandId === input.dismissedCommandId) return undefined;
  if (watch && spec)
    return {
      failedCommandId,
      watchId: watch.id,
      canResume: false,
      title: spec.attempt ? 'Limit still applies' : 'Usage limit reached',
      detail: watch.nextFireAt
        ? `${spec.attempt ? `Retry ${spec.attempt} of 3` : 'Resumes'} at ${clock(watch.nextFireAt, nowMs, locale)}`
        : 'Resuming now',
    };
  if (!stop) return undefined;
  if (stop.retriesExhausted)
    return {
      failedCommandId,
      canResume: false,
      title: 'Auto-resume stopped',
      detail: 'The limit still applied after 3 retries. Send a message when you are ready.',
    };
  return {
    failedCommandId,
    canResume: true,
    title: 'Usage limit reached',
    detail: `${stop.group ? `${stop.group} resets` : 'Resets'} at ${clock(stop.resetsAt, nowMs, locale)}`,
  };
}
