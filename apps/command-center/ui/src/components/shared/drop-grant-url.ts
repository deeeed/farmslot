import { DROP_GRANT_PARAM } from '@farmslot/protocol';

import { gatewayHttpOrigin, sameOriginGatewayHttpUrl } from '../../utils/gateway-origin.js';

/** A granted URL on this gateway at `path` (or under it, with a final slash), else undefined. */
export function dropGrantUrl(url: string, path: string): string | undefined {
  const origin = gatewayHttpOrigin();
  if (!URL.canParse(url, origin)) return undefined;
  const parsed = new URL(url, origin);
  const { pathname, searchParams } = parsed;
  const inPlace = path.endsWith('/') ? pathname.startsWith(path) : pathname === path;
  if (parsed.origin !== origin || !inPlace) return undefined;
  if (!searchParams.has(DROP_GRANT_PARAM) || searchParams.has('token')) return undefined;
  return sameOriginGatewayHttpUrl(parsed.toString());
}
