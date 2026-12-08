import { type NativeTurnTokens, nativeTurnTokens, type NativeTurnUsage } from '@farmslot/protocol';

import type { AcpObject } from './acp-rpc.js';

function acpCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isAcpObject(value: unknown): value is AcpObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** ACP `Usage` from a `session/prompt` result, at `usage` or `_meta.usage`. */
export function acpTurnTokens(response: AcpObject): NativeTurnTokens | undefined {
  return (
    nativeTurnTokens(response.usage) ??
    (isAcpObject(response._meta) ? nativeTurnTokens(response._meta.usage) : undefined)
  );
}

/** Folds one ACP `usage_update` (context window, optional cumulative cost) into the turn's usage. */
export function acpUsageUpdate(usage: NativeTurnUsage, update: AcpObject): NativeTurnUsage {
  const used = acpCount(update.used);
  const size = acpCount(update.size);
  const amount = isAcpObject(update.cost) ? acpCount(update.cost.amount) : undefined;
  const currency = isAcpObject(update.cost) ? update.cost.currency : undefined;
  return {
    ...usage,
    ...(used !== undefined && size !== undefined ? { context: { used, size } } : {}),
    ...(amount !== undefined && typeof currency === 'string' ? { cost: { amount, currency } } : {}),
  };
}

export type AcpExtensionNotificationHandler = (
  method: string,
  params: AcpObject,
  usage: NativeTurnUsage,
) => NativeTurnUsage | undefined;

export function applyAcpExtensionUsage(
  config: { extensionNotification?: AcpExtensionNotificationHandler },
  method: string,
  params: AcpObject,
  sessionId: string,
  command: { usage: NativeTurnUsage } | undefined,
): void {
  const handler = config.extensionNotification;
  if (!handler || !command || params.sessionId !== sessionId) return;
  const next = handler(method, params, command.usage);
  if (next) command.usage = next;
}
