import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import {
  authenticateGatewayClient,
  type GatewayAuthResult,
  type GatewayAuthRuntime,
  getHttpCredential,
  resolveRequestIp,
  sanitizeAuthFailureReason,
} from './auth.js';
import { authorizeGatewayHttp, type GatewayHttpResource } from './authorization.js';

function sendAuthFailure(res: ServerResponse, result: GatewayAuthResult): void {
  const status = result.rateLimited ? 429 : 401;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'WWW-Authenticate': 'Bearer realm="farmslot-gateway"',
    ...(result.retryAfterMs
      ? { 'Retry-After': String(Math.ceil(result.retryAfterMs / 1000)) }
      : {}),
  });
  res.end(
    JSON.stringify({
      error: result.rateLimited ? 'Rate limited' : 'Authentication required',
      reason: sanitizeAuthFailureReason(result.reason),
    }),
  );
}

export async function authorizeHttpPrincipal(params: {
  runtime: GatewayAuthRuntime;
  req: IncomingMessage;
  res: ServerResponse;
  resource: GatewayHttpResource;
  headerOnly?: boolean;
}): Promise<Principal | null> {
  try {
    if (params.runtime.resolver.isSoloMode()) {
      const resolved = params.runtime.resolver.resolveSessionPrincipal({
        authenticated: true,
        clientKind: 'companion',
      });
      if (resolved.ok) return resolved.principal;
    }
    const credential = getHttpCredential(params.req, params.headerOnly);
    const result = await authenticateGatewayClient({
      runtime: params.runtime,
      connectParams: {
        clientKind: 'companion',
        ...(credential?.transport === 'token' ? { token: credential.value } : {}),
      },
      clientIp: resolveRequestIp(params.req, params.runtime.store.env),
    });
    if (result.ok) {
      return authorizeGatewayHttp(
        params.runtime,
        {
          authenticated: true,
          clientKind: 'companion',
          authentication: result.authentication,
        },
        params.resource,
      );
    }
    sendAuthFailure(params.res, result);
    return null;
  } catch (error) {
    if (error instanceof GatewayMethodError) {
      params.res.writeHead(403, { 'Content-Type': 'application/json' });
      params.res.end(
        JSON.stringify({
          error: 'Forbidden',
          message: error.message,
          ...(error.userAction ? { userAction: error.userAction } : {}),
        }),
      );
      return null;
    }
    console.error(`[http/auth] error: ${(error as Error).message}`);
    params.res.writeHead(500, { 'Content-Type': 'application/json' });
    params.res.end(JSON.stringify({ error: 'Internal error' }));
    return null;
  }
}

export async function authorizeHttpRequest(params: {
  runtime: GatewayAuthRuntime;
  req: IncomingMessage;
  res: ServerResponse;
  resource: GatewayHttpResource;
  headerOnly?: boolean;
}): Promise<boolean> {
  if (params.runtime.resolver.isSoloMode()) return true;
  return (await authorizeHttpPrincipal(params)) !== null;
}
