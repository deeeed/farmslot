// observers.ts — Collector observer replacement route handler

import { Methods, type Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import { forgetGitHubAccountsClientInterest } from '../../integrations/github-accounts.js';
import { forgetGatewayUpdateClientInterest } from '../../methods/gateway-status.js';
import { forgetPRDetailClientInterest } from '../../methods/pr/detail-observations.js';
import { forgetPRListClientInterest } from '../../methods/pr/list-cache.js';
import { forgetProviderAccountsClientInterest } from '../../methods/provider-accounts.js';
import { upstreamObservers } from '../../resources/upstream-observers.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';

import type { RouteMethodContext } from './types.js';

export function handleResourceObserversReplace(
  params: unknown,
  actingPrincipal: Principal,
  context: RouteMethodContext,
): unknown {
  const { authRuntime, state } = context;
  if (state.clientKind !== 'ui' && state.clientKind !== 'companion')
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Collector observers require a viewer connection',
    );
  const ownerId = actingPrincipal.id;
  const ownerGeneration = actingPrincipal.generation ?? 0;
  const clientKind = state.clientKind;
  const replacement = upstreamObservers.prepareReplacement(state, params, {
    readerId: ownerId,
    isActive: () => context.isActiveClient(state) && state.clientKind === clientKind,
    assertRead: (query) => {
      const current = authorizeGatewayMethod(authRuntime, state, query.method);
      if (current.id !== ownerId || (current.generation ?? 0) !== ownerGeneration)
        throw new GatewayMethodError('AUTH_FORBIDDEN', 'Collector observer owner changed');
    },
    refuse: (error) => {
      const denied =
        error instanceof GatewayMethodError &&
        ['AUTH_REQUIRED', 'AUTH_FORBIDDEN'].includes(error.code);
      if (!denied) console.error('[upstream-observers] Read authorization failed:', error);
      state.ws.close(denied ? 1008 : 1011, 'Collector observation authority requires reconnect');
    },
  });
  const result = replacement.commit();
  if (result.applied) {
    if (upstreamObservers.manages(state, Methods.PR_LIST)) forgetPRListClientInterest(state.id);
    for (const detail of [Methods.PR_STATUS, Methods.PR_FOR_SLOT, Methods.PR_REVIEW_COMMENTS])
      if (upstreamObservers.manages(state, detail)) forgetPRDetailClientInterest(state.id, detail);
    if (upstreamObservers.manages(state, Methods.GATEWAY_STATUS))
      forgetGatewayUpdateClientInterest(state.id);
    if (upstreamObservers.manages(state, Methods.CONFIG_GITHUB_ACCOUNTS))
      forgetGitHubAccountsClientInterest(state.id);
    if (upstreamObservers.manages(state, Methods.PROVIDER_ACCOUNTS_SNAPSHOT))
      forgetProviderAccountsClientInterest(state.id);
  }
  return result;
}
