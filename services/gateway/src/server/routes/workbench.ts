// workbench.ts — ADR-080 Part A unified `#sessions` workbench routes (admin-only in Part A)
import { Methods } from '@farmslot/protocol';

import { runtimeCapabilityRetryClean } from '../../methods/shared-device-admin.js';
import { nativeSessionLinksRoute } from '../../native-control/session-links-route.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';
import { assertNativeWorkerRpcAccess } from '../../security/native-worker-access.js';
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

/** Each answer goes through the target's own RPC route, with that method's own access checks. */
function attentionPorts(ctx: DomainRouteContext): AttentionPorts {
  const authorize = async (method: string, params: unknown) => {
    const principal = authorizeGatewayMethod(ctx.authRuntime, ctx.state, method);
    await assertNativeWorkerRpcAccess(method, params);
    return principal;
  };
  return {
    respond: async (params) => {
      const method = Methods.NATIVE_SESSION_RESPOND;
      return nativeSessionLinksRoute(method, params, await authorize(method, params), ctx.emit);
    },
    resolveDecision: async (params) => {
      await authorize(Methods.RUN_RESOLVE_DECISION, params);
      return routeRunMethod(
        Methods.RUN_RESOLVE_DECISION,
        params,
        createRunRouteContext(ctx, createAttestationSession(ctx.state)),
      );
    },
    retryClean: async (params, expected) =>
      runtimeCapabilityRetryClean(
        params,
        await authorize(Methods.RUNTIME_CAPABILITY_RETRY_CLEAN, params),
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
