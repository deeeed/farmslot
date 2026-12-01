export const DEFAULT_RELEASE_FEED_URL =
  'https://api.github.com/repos/deeeed/farmslot/releases?per_page=30';
export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAX_RELEASE_FEED_BYTES = 2 * 1024 * 1024;

const SEMVER_RE = /^(?:[a-z-]+-)?v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DESKTOP_MAC_ASSET_RE = /^Farmslot-(?!Dev-)(?:.+?)(?:-(arm64|x64|universal))?\.(?:dmg|zip)$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.').filter(Boolean) : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join('.')}` : ''}`,
  };
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Number(left) < Number(right) ? -1 : 1;
    if (leftNum) return -1;
    if (rightNum) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a, b) {
  const left = typeof a === 'string' ? parseSemver(a) : a;
  const right = typeof b === 'string' ? parseSemver(b) : b;
  if (!left || !right) {
    throw new Error('Invalid semantic version.');
  }
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

export function isNewerVersion(candidateVersion, currentVersion) {
  const candidate = parseSemver(candidateVersion);
  const current = parseSemver(currentVersion);
  if (!candidate || !current) return false;
  return compareSemver(candidate, current) > 0;
}

export function hasDesktopMacAsset(release, targetArch = process.arch) {
  if (!release || typeof release !== 'object' || !Array.isArray(release.assets)) return false;
  const normalizedArch = targetArch === 'x64' ? 'x64' : targetArch === 'arm64' ? 'arm64' : null;
  return release.assets.some((asset) => {
    if (!asset || typeof asset.name !== 'string') return false;
    const match = DESKTOP_MAC_ASSET_RE.exec(asset.name);
    if (!match) return false;
    const assetArch = match[1]?.toLowerCase() ?? null;
    if (!assetArch || assetArch === 'universal' || !normalizedArch) return true;
    return assetArch === normalizedArch;
  });
}

export function validateReleaseUrl(value, options = {}) {
  const { allowedHosts = ['github.com'], allowedPathPrefix = '/deeeed/farmslot/releases/' } =
    options;
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new Error('Invalid release URL.');
  }
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Release URL must use https:// without embedded credentials.');
  }
  if (!allowedHosts.includes(url.hostname)) {
    throw new Error(`Release URL host "${url.hostname}" is not trusted.`);
  }
  if (allowedPathPrefix && !url.pathname.startsWith(allowedPathPrefix)) {
    throw new Error(`Release URL path "${url.pathname}" is outside the trusted releases path.`);
  }
  return url.href;
}

export function validateFeedUrl(value, options = {}) {
  const { allowLoopbackHttp = false } = options;
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new Error('Invalid release feed URL.');
  }
  const url = new URL(value);
  if (url.username || url.password) {
    throw new Error('Release feed URL must not contain embedded credentials.');
  }
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:' && allowLoopbackHttp && LOOPBACK_HOSTS.has(url.hostname)) {
    return url.href;
  }
  throw new Error('Release feed URL must use https://.');
}

export function isUpdateCheckDisabled(env = process.env) {
  return (
    env.FARMSLOT_DESKTOP_DISABLE_UPDATE_CHECK === '1' ||
    env.FARMSLOT_DESKTOP_DISABLE_UPDATE_CHECK === 'true' ||
    env.NODE_ENV === 'test'
  );
}

async function readFeedJsonWithLimit(response, maxBytes, signal) {
  if (signal?.aborted) {
    throw new Error('Release feed request timed out.');
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel();
          throw new Error('Release feed request timed out.');
        }
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`Release feed response exceeded size limit (${maxBytes} bytes).`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  }
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (signal?.aborted) throw new Error('Release feed request timed out.');
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Release feed response exceeded size limit (${maxBytes} bytes).`);
    }
    return JSON.parse(text);
  }
  const payload = await response.json();
  if (signal?.aborted) throw new Error('Release feed request timed out.');
  return payload;
}

export async function checkForAppUpdate({
  currentVersion,
  feedUrl = process.env.FARMSLOT_DESKTOP_RELEASE_FEED_URL || DEFAULT_RELEASE_FEED_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
  maxFeedBytes = MAX_RELEASE_FEED_BYTES,
  disabled = false,
  allowedReleaseHosts = ['github.com'],
  allowedReleasePathPrefix = '/deeeed/farmslot/releases/',
  allowLoopbackHttp = false,
  targetArch = process.arch,
} = {}) {
  if (disabled) {
    return { status: 'disabled', currentVersion };
  }
  const parsedCurrent = parseSemver(currentVersion);
  if (!parsedCurrent) {
    return { status: 'error', currentVersion, error: 'Current app version is not valid semver.' };
  }

  let validatedFeed;
  try {
    validatedFeed = validateFeedUrl(feedUrl, { allowLoopbackHttp });
  } catch (error) {
    return {
      status: 'error',
      currentVersion: parsedCurrent.normalized,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let payload;
  try {
    const response = await fetchImpl(validatedFeed, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Farmslot-Desktop/${parsedCurrent.normalized}`,
      },
    });
    if (response.status === 404) {
      return {
        status: 'up-to-date',
        currentVersion: parsedCurrent.normalized,
        latestVersion: parsedCurrent.normalized,
      };
    }
    if (!response.ok) {
      return {
        status: 'error',
        currentVersion: parsedCurrent.normalized,
        error: `Release feed returned HTTP ${response.status}.`,
      };
    }
    payload = await readFeedJsonWithLimit(response, maxFeedBytes, controller.signal);
  } catch (error) {
    return {
      status: 'error',
      currentVersion: parsedCurrent.normalized,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }

  const candidates = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? [payload]
      : null;

  if (!candidates) {
    return {
      status: 'error',
      currentVersion: parsedCurrent.normalized,
      error: 'Release feed returned an unexpected payload.',
    };
  }

  let bestRelease = null;
  let bestSemver = null;

  for (const item of candidates) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (item.draft === true || item.prerelease === true) continue;
    if (!hasDesktopMacAsset(item, targetArch)) continue;
    const tag = typeof item.tag_name === 'string' ? item.tag_name : '';
    const parsed = parseSemver(tag);
    if (!parsed) continue;
    if (!bestSemver || compareSemver(parsed, bestSemver) > 0) {
      bestRelease = item;
      bestSemver = parsed;
    }
  }

  if (!bestRelease || !bestSemver) {
    return {
      status: 'up-to-date',
      currentVersion: parsedCurrent.normalized,
      latestVersion: parsedCurrent.normalized,
    };
  }

  if (!isNewerVersion(bestSemver.normalized, parsedCurrent.normalized)) {
    return {
      status: 'up-to-date',
      currentVersion: parsedCurrent.normalized,
      latestVersion: bestSemver.normalized,
    };
  }

  let releaseUrl;
  try {
    releaseUrl = validateReleaseUrl(bestRelease.html_url, {
      allowedHosts: allowedReleaseHosts,
      allowedPathPrefix: allowedReleasePathPrefix,
    });
  } catch (error) {
    return {
      status: 'error',
      currentVersion: parsedCurrent.normalized,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    status: 'update-available',
    currentVersion: parsedCurrent.normalized,
    latestVersion: bestSemver.normalized,
    releaseUrl,
    releaseName:
      typeof bestRelease.name === 'string' && bestRelease.name.trim()
        ? bestRelease.name.trim()
        : `v${bestSemver.normalized}`,
    publishedAt:
      typeof bestRelease.published_at === 'string' &&
      Number.isFinite(Date.parse(bestRelease.published_at))
        ? new Date(bestRelease.published_at).toISOString()
        : null,
  };
}

export function createAppUpdater({
  currentVersion,
  feedUrl,
  intervalMs = DEFAULT_CHECK_INTERVAL_MS,
  fetchImpl = globalThis.fetch,
  disabled = isUpdateCheckDisabled(),
  onStateChange = () => {},
  allowedReleaseHosts,
  allowedReleasePathPrefix,
  allowLoopbackHttp = false,
  targetArch = process.arch,
} = {}) {
  let state = {
    status: disabled ? 'disabled' : 'idle',
    currentVersion,
    latestVersion: null,
    releaseUrl: null,
    releaseName: null,
    checkedAt: null,
    error: null,
  };
  let timer = null;
  let inflight = null;

  async function checkNow() {
    if (inflight) return inflight;
    inflight = checkForAppUpdate({
      currentVersion,
      feedUrl,
      fetchImpl,
      disabled,
      allowedReleaseHosts,
      allowedReleasePathPrefix,
      allowLoopbackHttp,
      targetArch,
    })
      .then((result) => {
        state = {
          status: result.status,
          currentVersion: result.currentVersion ?? currentVersion,
          latestVersion: result.latestVersion ?? null,
          releaseUrl: result.releaseUrl ?? null,
          releaseName: result.releaseName ?? null,
          checkedAt: new Date().toISOString(),
          error: result.error ?? null,
        };
        onStateChange(state);
        return state;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  function start() {
    if (disabled || timer) return;
    timer = setInterval(() => {
      void checkNow();
    }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  return {
    checkNow,
    start,
    stop,
    getState: () => ({ ...state }),
  };
}
