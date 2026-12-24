import type { ConfigProjectAutoRecoveryUpdateParams } from '@farmslot/protocol';

/** The project.json form of an auto-recovery update: only the fields that were sent. */
export function normalizeAutoRecoveryUpdate(
  update: ConfigProjectAutoRecoveryUpdateParams['autoRecovery'],
): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (typeof update.enabled === 'boolean') raw.enabled = update.enabled;
  if (update.maxAttempts !== undefined) raw.maxAttempts = update.maxAttempts;
  if (update.allowedSteps !== undefined) raw.allowedSteps = update.allowedSteps;
  if (update.allowedCategories !== undefined) raw.allowedCategories = update.allowedCategories;
  if (update.disabledPatterns !== undefined) raw.disabled_patterns = update.disabledPatterns;
  if (update.llm !== undefined) {
    raw.llm = {
      ...(typeof update.llm.enabled === 'boolean' ? { enabled: update.llm.enabled } : {}),
      ...(update.llm.dailyUsdCap !== undefined ? { dailyUsdCap: update.llm.dailyUsdCap } : {}),
      ...(update.llm.timeoutMs !== undefined ? { timeoutMs: update.llm.timeoutMs } : {}),
    };
  }
  return raw;
}
