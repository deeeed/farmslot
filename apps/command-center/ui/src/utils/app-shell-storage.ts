import {
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
} from '../gateway-url.js';

import { safeLsGet, safeLsSet } from './storage.js';

// Remembers which remote SHA the operator dismissed, so a newer update re-shows.
export const UPDATE_DISMISS_KEY = 'farmslot:update-banner-dismissed-sha';
export const WHATS_NEW_SEEN_VERSION_KEY = 'farmslot:whats-new-seen-version';

export interface StoredGatewayConnectionHints {
  candidates: string | null;
  url: string | null;
  source: string | null;
}

export function readDismissedUpdateSha(): string | null {
  return safeLsGet(UPDATE_DISMISS_KEY);
}

export function writeDismissedUpdateSha(sha: string): void {
  safeLsSet(UPDATE_DISMISS_KEY, sha);
}

export function readWhatsNewSeenVersion(): string | null {
  return safeLsGet(WHATS_NEW_SEEN_VERSION_KEY);
}

export function writeWhatsNewSeenVersion(version: string): void {
  safeLsSet(WHATS_NEW_SEEN_VERSION_KEY, version);
}

export function readStoredGatewayConnectionHints(): StoredGatewayConnectionHints {
  return {
    candidates: safeLsGet(GATEWAY_CANDIDATES_STORAGE_KEY),
    url: safeLsGet(GATEWAY_URL_STORAGE_KEY),
    source: safeLsGet(GATEWAY_SOURCE_STORAGE_KEY),
  };
}

export function storeOnboardingGatewayUrl(normalizedUrl: string): boolean {
  return (
    safeLsSet(GATEWAY_URL_STORAGE_KEY, normalizedUrl) &&
    safeLsSet(GATEWAY_CANDIDATES_STORAGE_KEY, JSON.stringify([normalizedUrl])) &&
    safeLsSet(GATEWAY_SOURCE_STORAGE_KEY, 'stored')
  );
}
