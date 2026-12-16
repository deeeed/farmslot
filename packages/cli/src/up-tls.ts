// up-tls.ts: the TLS part of `farmslot up` output. Links are built from the listener the
// running gateway reports on /health (bound port + covered hosts), never from this
// invocation's request, so a stale or failed listener is reported instead of advertised.
import { isTailnetGatewayUrl } from '@farmslot/protocol';

import { cyan, dim, yellow } from './colors.js';
import { readGatewayHealth } from './gateway-health.js';
import { DEFAULT_GATEWAY_PORT } from './gateway-profiles.js';
import type { ResolvedGatewayTls } from './gateway-tls.js';
import { hostNetwork } from './host-network.js';
import {
  type BoundGatewayTls,
  buildHostedGatewayCandidates,
  type HostedGatewayTarget,
} from './hosted-connect.js';
import type { OutputContext } from './output.js';

/**
 * The TLS listener the gateway actually bound, from its /health: links are built from this,
 * never from this invocation's request. A running gateway keeps its listener until restarted,
 * so a different request (or a listener that failed to bind) is reported, not advertised.
 */
export async function confirmedGatewayTls(
  port: number,
  requested: ResolvedGatewayTls | null,
  output: OutputContext,
  alreadyRunning: boolean,
  logPath: string,
): Promise<BoundGatewayTls | null> {
  let listen;
  try {
    listen = (await readGatewayHealth(`http://127.0.0.1:${port}/health`)).listen;
  } catch (error) {
    // /health answered moments ago; if it fails now, advertise no TLS rather than guess.
    output.notice(`${yellow('  TLS listener unknown')} ${dim(`(${(error as Error).message})`)}\n`);
    return null;
  }
  const bound = listen?.tlsPort ? { port: listen.tlsPort, sans: listen.tlsCertSans ?? null } : null;
  if (requested && requested.port !== bound?.port) {
    const restart = `farmslot down && farmslot up${port === DEFAULT_GATEWAY_PORT ? '' : ` --port ${port}`} --tls-port ${requested.port}`;
    const detail = bound
      ? `the running gateway serves TLS on :${bound.port}, not the requested :${requested.port}; restart to apply: ${restart}`
      : alreadyRunning
        ? `the running gateway has no TLS listener (requested :${requested.port}); restart to apply: ${restart}`
        : `the TLS listener did not start on :${requested.port}; serving ws:// only. See ${logPath}`;
    output.notice(`${yellow('  TLS not as requested')} ${dim(detail)}\n`);
  }
  return bound;
}

/** The wss:// URLs the connect link advertises: localhost first when covered, plus MagicDNS. */
export function advertisedTlsUrls(target: HostedGatewayTarget) {
  const urls = buildHostedGatewayCandidates(target, hostNetwork())
    .map((candidate) => candidate.url)
    .filter((url) => url.startsWith('wss://'));
  const tailnet = urls.find((url) => isTailnetGatewayUrl(url)) ?? null;
  const primary = urls.find((url) => url.startsWith('wss://localhost:')) ?? urls[0] ?? null;
  return { urls, primary, tailnet };
}

export function writeTlsLines(
  output: OutputContext,
  tlsPort: number,
  secure: { primary: string | null; tailnet: string | null },
) {
  if (secure.primary && secure.primary !== secure.tailnet) {
    output.write(
      `  ${dim('gateway (TLS)')}  ${cyan(secure.primary)} ${dim(`(TLS port ${tlsPort}, hosted HTTPS Command Center)`)}\n`,
    );
  }
  if (secure.tailnet) {
    output.write(
      `  ${dim('tailscale (TLS)')} ${cyan(secure.tailnet)} ${dim(`(TLS port ${tlsPort}, trusted cert, any tailnet device)`)}\n`,
    );
  }
}
