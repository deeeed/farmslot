// pair-deeplink-checks.mjs: the pair-via-deeplink proof's gateway address and invitation check.

/** localhost, not 127.0.0.1: the CLI finds its login by the profile URL a default install saves. */
export const proofGatewayUrl = (port) => `ws://localhost:${port}`;

/** The app must be connected over one of the exact URLs its code's invitation carried. */
export function assertInvitedUrl(minted, url) {
  if (!minted.includes(url))
    throw new Error(`App connected over ${url}, not one of the invited [${minted}].`);
}

/** The Metro CDP target of this exact app: never another app's or a generic `node` target. */
export function selectCompanionCdpTarget(targets, bundleId) {
  return targets.find((entry) => entry.appId === bundleId) ?? null;
}

/** True once the app's own JS bundle runs: its connection store exists. */
export const COMPANION_READY_PROBE = `
const r = globalThis.__r;
return Boolean(r?.getModules) && Boolean(Array.from(r.getModules().values())
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule?.exports?.useConnectionStore?.getState());`;
