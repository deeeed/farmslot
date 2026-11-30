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

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Bytes(input) {
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return out;
}

function sha256Hex(input) {
  const bytes = utf8Bytes(input);
  const bitLenHi = Math.floor(bytes.length / 0x20000000);
  const bitLenLo = (bytes.length << 3) >>> 0;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  bytes.push(
    (bitLenHi >>> 24) & 0xff,
    (bitLenHi >>> 16) & 0xff,
    (bitLenHi >>> 8) & 0xff,
    bitLenHi & 0xff,
    (bitLenLo >>> 24) & 0xff,
    (bitLenLo >>> 16) & 0xff,
    (bitLenLo >>> 8) & 0xff,
    bitLenLo & 0xff,
  );

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Array(64);

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function stringMatchesSecretFingerprint(text, secretCheck) {
  if (!secretCheck || typeof text !== 'string') return false;
  for (const check of secretCheck.checks) {
    if (text.length < check.length) continue;
    for (let i = 0; i <= text.length - check.length; i += 1) {
      if (sha256Hex(`${secretCheck.salt}:${text.slice(i, i + check.length)}`) === check.digest) {
        return true;
      }
    }
  }
  return false;
}

function containsDecodedSecret(value, secretCheck, depth = 0) {
  if (!secretCheck || depth > 4 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (stringMatchesSecretFingerprint(value, secretCheck)) return true;
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      try {
        return containsDecodedSecret(JSON.parse(trimmed), secretCheck, depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsDecodedSecret(entry, secretCheck, depth + 1));
  }
  if (typeof value === 'object') {
    return Object.entries(value).some(
      ([key, entry]) =>
        stringMatchesSecretFingerprint(key, secretCheck) ||
        containsDecodedSecret(entry, secretCheck, depth + 1),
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

const passwordCheck =
  typeof __EXPECTED_PASSWORD_CHECK__ === 'object' &&
  __EXPECTED_PASSWORD_CHECK__ !== null &&
  typeof __EXPECTED_PASSWORD_CHECK__.salt === 'string' &&
  __EXPECTED_PASSWORD_CHECK__.salt.length > 0 &&
  Array.isArray(__EXPECTED_PASSWORD_CHECK__.checks) &&
  __EXPECTED_PASSWORD_CHECK__.checks.length > 0 &&
  __EXPECTED_PASSWORD_CHECK__.checks.every(
    (entry) =>
      entry &&
      typeof entry.length === 'number' &&
      Number.isInteger(entry.length) &&
      entry.length > 0 &&
      typeof entry.digest === 'string' &&
      /^[0-9a-f]{64}$/u.test(entry.digest),
  )
    ? __EXPECTED_PASSWORD_CHECK__
    : null;
let parsedSecret = null;
if (typeof rawSecretRecord === 'string') {
  try {
    parsedSecret = JSON.parse(rawSecretRecord);
  } catch {
    parsedSecret = null;
  }
}

const rawPasswordInProfiles = containsDecodedSecret(rawProfiles, passwordCheck);
const rawPasswordInSecureStore = containsDecodedSecret(rawSecretRecord, passwordCheck);
const passwordPersisted = rawPasswordInProfiles || rawPasswordInSecureStore;
const secureStoreIsPersonSessionOnly = isStrictPersonSessionRecord(parsedSecret);
const profileHasNoPasswordSecret = Boolean(
  activeProfile && activeProfile.authMode !== 'password' && !activeProfile.presetSecret,
);
const storageRedactionVerified = Boolean(
  passwordCheck &&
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
