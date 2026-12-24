import { forgetGitHubAccountsClientInterest } from '../integrations/github-accounts.js';
import { dropMemberConnection } from '../member/readers.js';
import { forgetGatewayUpdateClientInterest } from '../methods/gateway-status.js';
import { forgetPRDetailClientInterest } from '../methods/pr/detail-observations.js';
import { forgetPRListClientInterest } from '../methods/pr/list-cache.js';
import { forgetProviderAccountsClientInterest } from '../methods/provider-accounts.js';
import { upstreamObservers } from '../resources/upstream-observers.js';

import type { ClientState } from './client-state.js';

/** A closed connection no longer keeps any upstream read going. */
export function forgetClientInterest(state: ClientState): void {
  upstreamObservers.disconnect(state);
  dropMemberConnection(state);
  forgetPRListClientInterest(state.id);
  forgetPRDetailClientInterest(state.id);
  forgetGatewayUpdateClientInterest(state.id);
  forgetGitHubAccountsClientInterest(state.id);
  forgetProviderAccountsClientInterest(state.id);
}
