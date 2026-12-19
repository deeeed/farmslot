// workbench.ts — ADR-080 Part A unified `#sessions` workbench routes (admin-only in Part A)
import { Methods } from '@farmslot/protocol';

import { runtimeCapabilityRetryClean } from '../../methods/shared-device-admin.js';
import { nativeSessionLinksRoute } from '../../native-control/session-links-route.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';
import { currentSessionPrincipal } from '../../security/work-originator.js';
import type { AttentionPorts } from '../../workbench/attention.js';
import { workbenchAttentionResolve, workbenchGet, workbenchList } from '../../workbench/service.js';
import { routeRunMethod } from '../run-route.js';

import {
  createAttestationSession,
  createRunRouteContext,
  type DomainRouteContext,
  type DomainRouteTable,
  generationLookup,
  routePrincipal,
} from './types.js';

/** Each answer goes through the target's own RPC route, with that method's own authorization. */
function attentionPorts(ctx: DomainRouteContext): AttentionPorts {
  const authorize = (method: string) => authorizeGatewayMethod(ctx.authRuntime, ctx.state, method);
  return {
    respond: (params) => {
      const method = Methods.NATIVE_SESSION_RESPOND;
      return nativeSessionLinksRoute(method, params, authorize(method), ctx.emit);
    },
    resolveDecision: (params) => {
      authorize(Methods.RUN_RESOLVE_DECISION);
      return routeRunMethod(
        Methods.RUN_RESOLVE_DECISION,
        params,
        createRunRouteContext(ctx, createAttestationSession(ctx.state)),
      );
    },
    retryClean: (params, expected) =>
      runtimeCapabilityRetryClean(
        params,
        authorize(Methods.RUNTIME_CAPABILITY_RETRY_CLEAN),
        generationLookup(ctx.authRuntime),
        expected,
      ),
  };
}

export const workbenchRoutes: DomainRouteTable = {
  [Methods.WORKBENCH_LIST]: (p) => workbenchList(p, currentSessionPrincipal()),
  [Methods.WORKBENCH_GET]: (p) => workbenchGet(p, currentSessionPrincipal()),
  [Methods.WORKBENCH_ATTENTION_RESOLVE]: (p, ctx) =>
    workbenchAttentionResolve(p, routePrincipal(ctx), attentionPorts(ctx)),
};
