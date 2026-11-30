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

// Read-only persistence check: verify neither saved profile metadata nor the SecureStore login
// record persists the raw fixture password or password auth mode. Never emit raw secrets.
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

const rawPasswordInProfiles = Boolean(
  expectedPassword && typeof rawProfiles === 'string' && rawProfiles.includes(expectedPassword),
);
const rawPasswordInSecureStore = Boolean(
  expectedPassword &&
  typeof rawSecretRecord === 'string' &&
  rawSecretRecord.includes(expectedPassword),
);
const passwordPersisted = rawPasswordInProfiles || rawPasswordInSecureStore;
const secureStoreIsPersonSessionOnly = Boolean(
  parsedSecret &&
  typeof parsedSecret === 'object' &&
  parsedSecret.format === 'farmslot.profile-login.v1' &&
  parsedSecret.kind === 'person' &&
  !('password' in parsedSecret),
);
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
