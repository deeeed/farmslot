import { getDesktopConnection, isDesktopClient } from './desktop-connection.js';
import {
  canDialImplicitGateway,
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_SIGNED_OUT_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
  parseHostedGatewayConnection,
  readStoredGatewayAuth,
  resolveGatewayConnectionSource,
  resolveGatewayWebSocketUrls,
} from './gateway-url.js';
import { retainedImplicitPersonGatewayUrls } from './person-session-storage.js';

interface ImportMetaWithEnv extends ImportMeta {
  env: Record<string, string | undefined>;
}

export interface GatewayAuthCredentials {
  token?: string;
  password?: string;
}

export interface BrowserGatewayConnection {
  urls: string[];
  auth: GatewayAuthCredentials;
  source: 'configured' | 'hosted' | 'stored' | 'implicit';
  explicit?: boolean;
  explicitPassword?: boolean;
  stripConnectFragment?: boolean;
  code?: string;
}

/** True when this bundle sits on a static host that does not serve the gateway's `/ws`. */
export function isStaticHostedBundle(): boolean {
  const env = (import.meta as ImportMetaWithEnv).env ?? {};
  return !canDialImplicitGateway(env.BASE_URL, Boolean(env.DEV));
}

/** Resolves the browser's gateway candidates from desktop, Vite env, hash link, or storage. */
export function resolveBrowserGatewayConnection(): BrowserGatewayConnection {
  if (isDesktopClient()) {
    const connection = getDesktopConnection();
    if (!connection) throw new Error('Desktop connection has not been initialized.');
    return {
      urls: [connection.url],
      auth: { token: connection.token, password: connection.password },
      source: 'configured',
      explicit: connection.pending === true,
      explicitPassword: connection.pending === true && Boolean(connection.password),
    };
  }
  const env = (import.meta as ImportMetaWithEnv).env ?? {};
  const storedAuth = readStoredGatewayAuth();
  const hosted = parseHostedGatewayConnection(location.hash);
  const rawHash = location.hash.slice(1);
  const hashSplit = rawHash.indexOf('?');
  const hasConnectFragment = new URLSearchParams(
    hashSplit < 0 ? rawHash : rawHash.slice(hashSplit + 1),
  ).has('connect');
  const signedOut = localStorage.getItem(GATEWAY_SIGNED_OUT_STORAGE_KEY) === 'true';
  // Keep hosted-link credential provenance strictly separate from legacy browser storage,
  // and never accept person passwords from hosted connect links (prompt on the selected gateway).
  const hasHostedCredential = Boolean(hosted.code || hosted.token);
  const token = signedOut ? undefined : hasHostedCredential ? hosted.token : storedAuth.token;
  const password = signedOut || hasHostedCredential ? undefined : storedAuth.password;
  const storedCandidates = localStorage.getItem(GATEWAY_CANDIDATES_STORAGE_KEY);
  const storedGatewayUrl = localStorage.getItem(GATEWAY_URL_STORAGE_KEY);
  const storedSource = localStorage.getItem(GATEWAY_SOURCE_STORAGE_KEY);
  const devGatewayPort = env.DEV ? env.VITE_FARMSLOT_DEV_GATEWAY_PORT : undefined;
  let urls = resolveGatewayWebSocketUrls(
    env.VITE_FARMSLOT_GATEWAY_URL,
    location,
    storedCandidates,
    storedGatewayUrl,
    devGatewayPort,
  );
  let source = resolveGatewayConnectionSource(
    env.VITE_FARMSLOT_GATEWAY_URL,
    location,
    storedCandidates,
    storedGatewayUrl,
    storedSource,
    devGatewayPort,
  );
  if (source === 'implicit' && devGatewayPort && !hosted.code && !hosted.token) {
    // The pre-LAN dev UI used its own /ws proxy. Keep that saved login at its
    // original endpoint rather than sending its refresh credential to a new URL.
    const previous = resolveGatewayWebSocketUrls(undefined, location);
    const retained = retainedImplicitPersonGatewayUrls(urls, previous, Boolean(token || password));
    if (retained !== urls) {
      urls = retained;
      source = 'stored';
    }
  }
  return {
    urls,
    source,
    explicit: hasHostedCredential,
    explicitPassword: false,
    stripConnectFragment: hasConnectFragment,
    code: hosted.code,
    auth: {
      ...(token ? { token } : {}),
      ...(password ? { password } : {}),
    },
  };
}
