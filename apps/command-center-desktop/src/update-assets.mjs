// Which hosts an app update may come from, and which release files it needs.
export const TRUSTED_UPDATE_HOSTS = [
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
];
export const CHECKSUMS_NAME = 'SHA256SUMS';

const DOWNLOAD_PATH_PREFIX = '/deeeed/farmslot/releases/download/';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/** Accept HTTPS on a trusted host. Only tests pass `allowLoopbackHttp`, for a local server. */
export function validateUpdateUrl(value, { allowLoopbackHttp = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new Error('Invalid update URL.');
  }
  const url = new URL(value);
  if (url.username || url.password) {
    throw new Error('Update URL must not contain embedded credentials.');
  }
  if (allowLoopbackHttp && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) {
    return url.href;
  }
  if (url.protocol !== 'https:') throw new Error('Update URL must use https://.');
  if (!TRUSTED_UPDATE_HOSTS.includes(url.hostname) || url.port) {
    throw new Error(`Update host "${url.host}" is not trusted.`);
  }
  return url.href;
}

/** GET `value`, checking the address of every redirect before it is requested. */
export async function fetchTrusted(
  value,
  { allowLoopbackHttp = false, fetchImpl = globalThis.fetch, headers, signal } = {},
) {
  let url = validateUpdateUrl(value, { allowLoopbackHttp });
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal, headers });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('Update server sent a redirect without an address.');
    url = validateUpdateUrl(new URL(location, url).href, { allowLoopbackHttp });
  }
  throw new Error('Update server redirected too many times.');
}

/** The zip for this architecture and the checksum file of a `desktop-v<version>` release. */
export function resolveUpdateAssets(release, { version, arch, allowLoopbackHttp = false }) {
  const tag = `desktop-v${version}`;
  if (release?.tag_name !== tag) throw new Error(`Release ${tag} has no in-app update.`);
  const find = (name) => {
    const matches = (Array.isArray(release.assets) ? release.assets : []).filter(
      (asset) => asset?.name === name,
    );
    if (matches.length !== 1) throw new Error(`Release ${tag} does not contain ${name}.`);
    const url = validateUpdateUrl(matches[0].browser_download_url, { allowLoopbackHttp });
    if (new URL(url).pathname !== `${DOWNLOAD_PATH_PREFIX}${tag}/${name}`) {
      throw new Error(`The address of ${name} is outside release ${tag}.`);
    }
    return { name, url };
  };
  return { version, zip: find(`Farmslot-${version}-${arch}.zip`), checksums: find(CHECKSUMS_NAME) };
}

/** The SHA-256 that `SHA256SUMS` lists for `name`; it must list it exactly once. */
export function checksumFor(text, name) {
  const digests = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/i.exec(line);
    if (match?.[2] === name) digests.push(match[1].toLowerCase());
  }
  if (digests.length !== 1) {
    throw new Error(`${CHECKSUMS_NAME} must list ${name} exactly once.`);
  }
  return digests[0];
}
