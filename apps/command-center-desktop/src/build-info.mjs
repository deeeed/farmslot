import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function normalizeBuildInfo(raw, fallbackVersion = '0.0.0') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      version: fallbackVersion,
      commitSha: 'unknown',
      builtAt: null,
      dirty: false,
      arch: null,
    };
  }
  const version =
    typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : fallbackVersion;
  const commitSha =
    typeof raw.commitSha === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.commitSha.trim())
      ? raw.commitSha.trim().toLowerCase()
      : 'unknown';
  const builtAt =
    typeof raw.builtAt === 'string' && Number.isFinite(Date.parse(raw.builtAt))
      ? new Date(raw.builtAt).toISOString()
      : null;
  const dirty = raw.dirty === true;
  const arch = typeof raw.arch === 'string' && raw.arch.trim() ? raw.arch.trim() : null;
  return { version, commitSha, builtAt, dirty, arch };
}

/**
 * Packaged apps keep build-info.json in Contents/Resources, outside app.asar: electron-builder
 * leaves files listed in `extraResources` out of the archive. Pass `process.resourcesPath` there.
 */
export function readBuildInfo(root, fallbackVersion = '0.0.0', resourcesPath = undefined) {
  const candidates = [join(root, 'ui-dist', 'build-info.json'), join(root, 'build-info.json')];
  if (resourcesPath) candidates.push(join(resourcesPath, 'build-info.json'));
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      return normalizeBuildInfo(parsed, fallbackVersion);
    } catch {
      // Fall back to the next candidate or default metadata when missing.
    }
  }
  return normalizeBuildInfo(null, fallbackVersion);
}

export function shortCommitSha(commitSha) {
  if (typeof commitSha !== 'string' || !commitSha || commitSha === 'unknown') return 'dev';
  return commitSha.slice(0, 7);
}

export function formatBuildLabel(buildInfo) {
  const sha = shortCommitSha(buildInfo?.commitSha);
  const dirty = buildInfo?.dirty ? '-dirty' : '';
  const version = buildInfo?.version || '0.0.0';
  return `v${version} (${sha}${dirty})`;
}
