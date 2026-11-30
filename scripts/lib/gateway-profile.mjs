// Automation and proof scripts share the CLI's explicit profile resolution.
// No profile means no credential. Keep service/test profiles in their own home.
import { fileURLToPath } from 'node:url';

import { register } from 'tsx/esm/api';

async function loadCliGatewayProfiles() {
  // tsImport also registers a CommonJS loader that consumes the inherited config
  // before its explicit options. These scripts only need a scoped ESM loader.
  const loader = register({
    namespace: 'automation-gateway-profile',
    tsconfig: fileURLToPath(new URL('../../packages/cli/tsconfig.json', import.meta.url)),
  });
  try {
    return await loader.import('../../packages/cli/src/gateway-profiles.ts', import.meta.url);
  } finally {
    await loader.unregister();
  }
}

function exactGatewayUrlKey(raw) {
  try {
    const parsed = new URL(raw);
    const port = parsed.port || (parsed.protocol === 'wss:' ? '443' : '80');
    return `${parsed.protocol}//${parsed.hostname}:${port}${parsed.pathname}${parsed.search}`;
  } catch {
    return undefined;
  }
}

function matchesProfileGatewayUrl(requestedUrl, profileUrl) {
  const requestedKey = exactGatewayUrlKey(requestedUrl);
  const profileKey = exactGatewayUrlKey(profileUrl);
  return Boolean(requestedKey && profileKey && requestedKey === profileKey);
}

export async function automationGatewayUrl(
  requestedUrl = process.env.FARMSLOT_GATEWAY,
  name = process.env.FARMSLOT_GATEWAY_PROFILE,
) {
  if (!name) return requestedUrl ?? null;
  const { loadProfiles } = await loadCliGatewayProfiles();
  const profile = loadProfiles().gateways[name];
  if (!profile) throw new Error(`Unknown gateway profile '${name}'`);
  const url = requestedUrl ?? profile.url;
  if (!matchesProfileGatewayUrl(url, profile.url))
    throw new Error('Selected profile does not match the requested gateway URL');
  return url;
}

/**
 * Loads the named profile's gateway target and token credential.
 * Pass `requestedUrl = null` to load the named profile directly without inheriting
 * `process.env.FARMSLOT_GATEWAY` (used by explicit loopback proxy overrides).
 */
export async function automationGatewayTarget(
  requestedUrl = process.env.FARMSLOT_GATEWAY,
  name = process.env.FARMSLOT_GATEWAY_PROFILE,
) {
  if (!name) return null;
  const { loadProfiles } = await loadCliGatewayProfiles();
  const profile = loadProfiles().gateways[name];
  if (!profile) throw new Error(`Unknown gateway profile '${name}'`);
  const url = requestedUrl ?? profile.url;
  if (!matchesProfileGatewayUrl(url, profile.url))
    throw new Error('Selected profile does not match the requested gateway URL');
  if (profile.authMode !== 'token' || !profile.secret)
    throw new Error('Select an authenticated automation/test profile');
  return { url, credential: { token: profile.secret } };
}

export async function automationGatewayToken(name = process.env.FARMSLOT_GATEWAY_PROFILE) {
  const target = await automationGatewayTarget(process.env.FARMSLOT_GATEWAY, name);
  if (!target) throw new Error('Select an authenticated automation/test gateway profile');
  return target.credential.token;
}
