const modules = Array.from(__r.getModules().values());
const connection = modules
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule.exports.useConnectionStore.getState();
if (!connection || connection.initializing || !connection.client) {
  throw new Error('Companion connection store has not finished restoring saved sessions yet.');
}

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

const storedProfiles = [];
if (Array.isArray(connection.profiles)) {
  storedProfiles.push(...connection.profiles);
}
if (asyncStorage) {
  try {
    const rawProfiles = await asyncStorage.getItem('@farmslot:gatewayProfiles');
    if (typeof rawProfiles === 'string') {
      const parsedProfiles = JSON.parse(rawProfiles);
      if (Array.isArray(parsedProfiles)) storedProfiles.push(...parsedProfiles);
    }
  } catch {
    // Ignore malformed persisted profiles during baseline capture.
  }
}

const activeProfileId =
  connection.activeProfileId ||
  (asyncStorage ? await asyncStorage.getItem('@farmslot:activeGatewayProfileId') : null) ||
  null;

const seenKeys = new Set();
const persistedSessionByProfileId = new Map();
const priorSessionIds = new Set();
if (typeof connection.personSession?.id === 'string' && connection.personSession.id) {
  priorSessionIds.add(connection.personSession.id);
}

if (secureStore) {
  for (const profile of storedProfiles) {
    if (!profile || typeof profile !== 'object') continue;
    const secretKey =
      profile.secretStorageKey ??
      (typeof profile.id === 'string' && profile.id
        ? `farmslot.gateway-profile.${profile.id}.secret`
        : null);
    if (!secretKey || seenKeys.has(secretKey)) continue;
    seenKeys.add(secretKey);
    try {
      const rawRecord = await secureStore.getItemAsync(secretKey);
      if (typeof rawRecord !== 'string') continue;
      const parsed = JSON.parse(rawRecord);
      const sessionId =
        parsed?.format === 'farmslot.profile-login.v1' &&
        parsed?.kind === 'person' &&
        typeof parsed?.auth?.session?.id === 'string' &&
        parsed.auth.session.id
          ? parsed.auth.session.id
          : null;
      if (sessionId) {
        priorSessionIds.add(sessionId);
        if (typeof profile.id === 'string' && profile.id) {
          persistedSessionByProfileId.set(profile.id, sessionId);
        }
      }
    } catch {
      // Ignore unreadable SecureStore records during baseline capture.
    }
  }
}

const persistedActiveSessionId = activeProfileId
  ? (persistedSessionByProfileId.get(activeProfileId) ?? null)
  : null;
const priorSessionId =
  (typeof connection.personSession?.id === 'string' && connection.personSession.id
    ? connection.personSession.id
    : null) ?? persistedActiveSessionId;

return {
  initialized: true,
  priorSessionId,
  priorSessionIds: Array.from(priorSessionIds),
  priorGatewayUrl: connection.gatewayUrl ?? null,
};
