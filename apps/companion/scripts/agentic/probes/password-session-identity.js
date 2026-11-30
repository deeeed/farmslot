const modules = Array.from(__r.getModules().values());
const connection = modules
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule.exports.useConnectionStore.getState();
if (
  !connection ||
  connection.signedOut ||
  connection.status !== 'connected' ||
  !connection.gatewayUrl ||
  !connection.principalId ||
  !connection.personSession?.id
) {
  throw new Error('Companion is not connected with an active person device session');
}
const listed = await connection.client.request('auth.session.list', {});
const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
const activeOnGateway = sessions.some(
  (session) => session && session.id === connection.personSession.id && session.revokedAt === null,
);
if (!activeOnGateway) {
  throw new Error(`Device session ${connection.personSession.id} is not active on the gateway`);
}

function containsDecodedSecret(value, secret, depth = 0) {
  if (!secret || depth > 4 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (value.includes(secret)) return true;
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      try {
        return containsDecodedSecret(JSON.parse(trimmed), secret, depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsDecodedSecret(entry, secret, depth + 1));
  }
  if (typeof value === 'object') {
    return Object.entries(value).some(
      ([key, entry]) => key.includes(secret) || containsDecodedSecret(entry, secret, depth + 1),
    );
  }
  return false;
}

function isStrictPersonSessionRecord(parsedSecret) {
  if (!parsedSecret || typeof parsedSecret !== 'object' || Array.isArray(parsedSecret)) {
    return false;
  }
  const allowedTopKeys = new Set(['format', 'kind', 'gatewayUrl', 'auth']);
  if (Object.keys(parsedSecret).some((key) => !allowedTopKeys.has(key))) return false;
  if (
    parsedSecret.format !== 'farmslot.profile-login.v1' ||
    parsedSecret.kind !== 'person' ||
    typeof parsedSecret.gatewayUrl !== 'string' ||
    !parsedSecret.auth ||
    typeof parsedSecret.auth !== 'object' ||
    Array.isArray(parsedSecret.auth)
  ) {
    return false;
  }
  const allowedAuthKeys = new Set(['refreshToken', 'session']);
  if (Object.keys(parsedSecret.auth).some((key) => !allowedAuthKeys.has(key))) return false;
  return (
    typeof parsedSecret.auth.refreshToken === 'string' &&
    Boolean(parsedSecret.auth.session && typeof parsedSecret.auth.session === 'object')
  );
}

// Read-only persistence check: decode stored JSON values so escaped quotes/backslashes cannot
// hide the raw password, and verify strict person-session-only shape. Never emit raw secrets.
const asyncStorageModule = modules.find(
  (m) =>
    m.verboseName?.includes('async-storage') &&
    (typeof m.publicModule?.exports?.default?.getItem === 'function' ||
      typeof m.publicModule?.exports?.getItem === 'function'),
);
const asyncStorage =
  asyncStorageModule?.publicModule?.exports?.default ?? asyncStorageModule?.publicModule?.exports;
const secureStore = modules.find(
  (m) =>
    m.verboseName?.includes('expo-secure-store') &&
    typeof m.publicModule?.exports?.getItemAsync === 'function',
)?.publicModule?.exports;

const activeProfile = Array.isArray(connection.profiles)
  ? connection.profiles.find((profile) => profile?.id === connection.activeProfileId)
  : undefined;
const secretKey =
  activeProfile?.secretStorageKey ??
  (activeProfile?.id ? `farmslot.gateway-profile.${activeProfile.id}.secret` : null);

const rawProfiles = asyncStorage ? await asyncStorage.getItem('@farmslot:gatewayProfiles') : null;
const rawSecretRecord = secureStore && secretKey ? await secureStore.getItemAsync(secretKey) : null;

const expectedPassword = typeof __EXPECTED_PASSWORD__ === 'string' ? __EXPECTED_PASSWORD__ : '';
let parsedSecret = null;
if (typeof rawSecretRecord === 'string') {
  try {
    parsedSecret = JSON.parse(rawSecretRecord);
  } catch {
    parsedSecret = null;
  }
}

const rawPasswordInProfiles = containsDecodedSecret(rawProfiles, expectedPassword);
const rawPasswordInSecureStore = containsDecodedSecret(rawSecretRecord, expectedPassword);
const passwordPersisted = rawPasswordInProfiles || rawPasswordInSecureStore;
const secureStoreIsPersonSessionOnly = isStrictPersonSessionRecord(parsedSecret);
const profileHasNoPasswordSecret = Boolean(
  activeProfile && activeProfile.authMode !== 'password' && !activeProfile.presetSecret,
);
const storageRedactionVerified = Boolean(
  expectedPassword &&
  !passwordPersisted &&
  typeof rawProfiles === 'string' &&
  typeof rawSecretRecord === 'string' &&
  secureStoreIsPersonSessionOnly &&
  profileHasNoPasswordSecret,
);

return {
  gatewayUrl: connection.gatewayUrl,
  principalId: connection.principalId,
  sessionId: connection.personSession.id,
  activeOnGateway: true,
  passwordPersisted,
  storageRedactionVerified,
};
