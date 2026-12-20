import { colors } from './palette';

/** Usage billing modes in charts, legends and tags. */
export const BILLING_COLORS = {
  subscription: '#6b9cf0',
  metered: '#e3a33b',
  local: '#3ec48f',
  unknown: colors.statusUnknown,
} as const;
