import type { FleetHealthFact, FleetHealthSeverity } from '@farmslot/protocol';

import { colors } from '../../lib/theme';

export const SEVERITY_COLORS: Record<FleetHealthSeverity, string> = {
  healthy: colors.statusOk,
  warning: colors.statusWarn,
  degraded: colors.statusFail,
  offline: colors.statusFail,
};

export const STATUS_COLORS: Record<FleetHealthFact['status'], string> = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  unknown: colors.textMuted,
};
