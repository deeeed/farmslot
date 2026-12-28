import { ANALYTICS_WINDOWS, type AnalyticsWindow } from '../contracts/analytics-cost.js';
import { ACCOUNT_REF_PATTERN } from '../contracts/provider-accounts.js';

import { viewChoiceField, type ViewStateField, viewTextField } from './view-state.js';

export const SUBSCRIPTIONS_ROUTE = 'config/subscriptions';

const accountText = viewTextField('account');

/** The expanded account. Only a gateway-issued reference is read or written, never an email. */
const accountField: ViewStateField<string> = {
  key: accountText.key,
  read: (params) => {
    const value = accountText.read(params);
    return ACCOUNT_REF_PATTERN.test(value) ? value : '';
  },
  write: (params, value) => accountText.write(params, ACCOUNT_REF_PATTERN.test(value) ? value : ''),
};

/** `#config/subscriptions` display state. Defaults are omitted from the hash. */
export const SUBSCRIPTIONS_VIEW = {
  range: viewChoiceField<AnalyticsWindow>('range', '7d', ANALYTICS_WINDOWS),
  provider: viewTextField('provider'),
  machine: viewTextField('machine'),
  account: accountField,
} as const;

/** The Subscriptions tab, on one machine's accounts when `machine` is given. */
export function subscriptionsHash(machine = ''): string {
  const params = new URLSearchParams();
  SUBSCRIPTIONS_VIEW.machine.write(params, machine);
  const query = params.toString();
  return `#${SUBSCRIPTIONS_ROUTE}${query ? `?${query}` : ''}`;
}
