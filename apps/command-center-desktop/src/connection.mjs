import { parsePersonSessionAuth } from '@farmslot/protocol';

export function normalizeGatewayUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length > 2048) {
    throw new Error('Enter a gateway WebSocket URL.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Enter a gateway WebSocket URL.');
  }
  const url = new URL(trimmed);
  if (
    !['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Use ws://, wss://, http://, or https:// without credentials, query parameters, or a fragment.',
    );
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (url.pathname === '/' || url.pathname === '') {
      url.pathname = '/ws';
    }
  }
  // Strip harmless bare empty '?' / '#' so previously saved URLs remain readable and canonical.
  url.search = '';
  url.hash = '';
  return url.href;
}

export function validateConnection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Connection must be an object.');
  }
  if (
    Object.keys(value).some(
      (key) =>
        !['url', 'token', 'password', 'rememberMe', 'personSession', 'pending'].includes(key),
    )
  ) {
    throw new Error('Unknown connection field.');
  }
  const normalizedUrl = normalizeGatewayUrl(value.url);
  if (value.rememberMe !== undefined && typeof value.rememberMe !== 'boolean') {
    throw new Error('Remember me must be a boolean.');
  }
  const connection = { url: normalizedUrl, rememberMe: value.rememberMe !== false };
  for (const key of ['token', 'password']) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'string' || value[key].length > 16384) {
        throw new Error(`Invalid ${key}.`);
      }
      if (value[key]) connection[key] = value[key];
    }
  }
  if (connection.token && connection.password)
    throw new Error('Choose token or password authentication.');
  if (value.pending !== undefined) {
    if (typeof value.pending !== 'boolean') throw new Error('Pending sign-in must be a boolean.');
    if (value.pending) connection.pending = true;
  }
  if (value.personSession !== undefined) {
    const session =
      value.personSession === null ? null : parsePersonSessionAuth(value.personSession);
    if (value.personSession !== null && !session) throw new Error('Invalid device sign-in.');
    if (connection.token || connection.password)
      throw new Error('Choose a device session or a service credential.');
    connection.personSession = session;
  }
  return connection;
}
