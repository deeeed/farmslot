// gateway-status-message.ts: the disconnected-state copy the Command Center shows,
// one message per distinct cause (gateway down, mixed content). Local Network Access
// has its own actionable prompt (components/shared/local-network-access-prompt.ts), so
// the gateway-down copy is suppressed while it holds the socket.

import { gatewayWebSocketToHttpOrigin } from './gateway-url.js';

/**
 * Copy shown while the UI is waiting to reach a genuinely-down gateway (http origin, or a
 * reachable wss endpoint). Names the endpoint and teaches the escape so an install-time
 * connection race is not mistaken for a failure.
 */
export function gatewayWaitingMessage(gatewayUrl: string): string {
  return `Waiting for gateway on ${gatewayUrl}; if this persists: run \`farmslot up\`, then check ~/.farmslot/gateway.log`;
}

/**
 * Copy shown when the browser itself is blocking the local gateway as mixed content (an
 * insecure ws:// endpoint reached from an https origin). Chrome 150's per-site "Insecure
 * content = Allow" setting does NOT unblock this (verified: ws:// still closes 1006). The
 * easy escape is now a locally-trusted TLS cert so the gateway serves wss:// (`farmslot certs
 * setup`); serving the UI from a local http origin remains a fallback.
 */
export function gatewayInsecureBlockedMessage(): string {
  return [
    "This page can't reach a local ws:// gateway (browser policy). One-time fix: run `farmslot certs setup`, then `farmslot up`, then reload this page; the gateway will be reachable over wss://. It needs either Tailscale signed in with HTTPS certificates enabled (trusted `<host>.ts.net` cert) or mkcert (`brew install mkcert`) for localhost and LAN addresses.",
    'Fallback: serve the UI from a local http origin instead (build the ui, serve dist over http) with the same #connect payload.',
  ].join('\n');
}

/**
 * First-connection hint when every candidate (from a #connect payload, say) is a ws:// gateway
 * this https page may not open: name it and give both ways out, the gateway's own http UI and
 * TLS, instead of a generic onboarding with no reason.
 */
export function gatewayTlsMissingHint(gatewayUrl: string): { text: string; gatewayUiUrl: string } {
  const gatewayUiUrl = `${gatewayWebSocketToHttpOrigin(gatewayUrl)}/`;
  return {
    text: `TLS missing: open gateway UI or run \`farmslot certs setup\`. This https page cannot open ${gatewayUrl} (no TLS); open ${gatewayUiUrl} on your network, or run \`farmslot certs setup\` then \`farmslot up\` and reload.`,
    gatewayUiUrl,
  };
}

/**
 * Pick the disconnected-state copy: the mixed-content explanation when the browser is blocking
 * every candidate; nothing while Local Network Access holds the socket with no candidate left to
 * retry (the gateway may be fine; the permission prompt carries the action); otherwise the
 * "gateway is genuinely down" teaching, also while a permitted candidate (e.g. this machine's
 * localhost) keeps retrying next to the permission prompt. Different states, different fixes.
 */
export function gatewayStatusMessage(client: {
  gatewayUrl: string;
  insecureContentBlocked: boolean;
  localNetwork: {
    held(): 'prompt' | 'denied' | null;
    choose(current: string): string | null;
  };
}): string {
  if (client.insecureContentBlocked) return gatewayInsecureBlockedMessage();
  const retryUrl = client.localNetwork.choose(client.gatewayUrl);
  return client.localNetwork.held() && retryUrl === null
    ? ''
    : gatewayWaitingMessage(retryUrl ?? client.gatewayUrl);
}
