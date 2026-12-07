/** Best-effort local mirror seeding for cold review-workspace bare caches.
 * Concatenated into the node-side workspace script after cache/identity/git/directory bindings.
 */
export const REVIEW_WORKSPACE_SEED_SCRIPT = String.raw`
const SEED_REF = 'refs/farmslot/seed';
function normalizeGitHost(host) {
  const lower = host.toLowerCase();
  // Local multi-account SSH config aliases such as github.com-personal map to github.com.
  return /^github\.com-[a-z0-9_-]+$/.test(lower) ? 'github.com' : lower;
}
function canonicalRemoteSlug(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let host = '';
  let repoPath = '';
  const urlMatch = /^(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?([^/:\s]+)(?::\d+)?\/(.+)$/i.exec(trimmed);
  if (urlMatch) {
    host = urlMatch[1];
    repoPath = urlMatch[2];
  } else {
    const scpMatch = /^(?:[^/@:\s]+@)?([A-Za-z0-9._-]+):([^/\s].*)$/.exec(trimmed);
    if (!scpMatch) return null;
    host = scpMatch[1];
    repoPath = scpMatch[2];
  }
  repoPath = repoPath.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^\/+/, '');
  if (!host || !repoPath || repoPath.includes('..') || !repoPath.includes('/')) return null;
  return normalizeGitHost(host) + '/' + repoPath.toLowerCase();
}
function sameRepositoryOrigin(candidateOrigin, targetUrl) {
  if (typeof candidateOrigin !== 'string' || typeof targetUrl !== 'string') return false;
  const left = candidateOrigin.trim();
  const right = targetUrl.trim();
  if (!left || !right) return false;
  if (left === right) return true;
  const leftSlug = canonicalRemoteSlug(left);
  const rightSlug = canonicalRemoteSlug(right);
  if (leftSlug && rightSlug) return leftSlug === rightSlug;
  if (path.isAbsolute(left) && path.isAbsolute(right)) {
    try {
      return fs.realpathSync(left) === fs.realpathSync(right);
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      return false;
    }
  }
  return false;
}
async function ensureBareCache() {
  // Reinitialization repairs interrupted creation and preserves existing bare-cache objects/refs.
  if (fs.existsSync(cache)) directory(cache);
  const newlyInitialized = !['config', 'HEAD', 'objects'].every((name) => fs.existsSync(path.join(cache, name)));
  if (newlyInitialized) await git(['init', '--bare', cache], 'init-cache');
  directory(cache);
  if (await git(['--git-dir', cache, 'rev-parse', '--is-bare-repository']) !== 'true') throw new Error('Review cache is not bare');
  if (!(await git(['--git-dir', cache, 'remote']))) await git(['--git-dir', cache, 'remote', 'add', 'origin', identity.repositoryUrl], 'configure-cache');
  if (await git(['--git-dir', cache, 'remote', 'get-url', 'origin']) !== identity.repositoryUrl) throw new Error('Review cache origin changed');
  return newlyInitialized;
}
async function seedCacheFromLocal(newlyInitialized) {
  const candidates = Array.isArray(input.seedRepositories) ? input.seedRepositories : [];
  if (!candidates.length) return false;
  if (!newlyInitialized && (await git(['--git-dir', cache, 'for-each-ref', '--count=1']))) return false;
  const cacheReal = fs.realpathSync(cache);
  const limit = Math.min(candidates.length, 16);
  for (let index = 0; index < limit; index += 1) {
    const candidate = candidates[index];
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || candidate.includes('\0')) continue;
    try {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) continue;
      if (fs.realpathSync(candidate) === cacheReal) continue;
      const isGitRoot =
        fs.existsSync(path.join(candidate, '.git')) ||
        (fs.existsSync(path.join(candidate, 'HEAD')) && fs.existsSync(path.join(candidate, 'objects')));
      if (!isGitRoot) continue;
      const candidateOrigin = await git(['-C', candidate, 'config', '--get', 'remote.origin.url']);
      if (!sameRepositoryOrigin(candidateOrigin, identity.repositoryUrl)) continue;
      // Anchor fetched objects under a temporary ref so the subsequent origin fetch negotiates
      // common commits (have lines) and transfers only the delta without creating alternates.
      await git(['--git-dir', cache, 'fetch', '--no-tags', '--quiet', candidate, '+HEAD:' + SEED_REF], 'seed-cache');
      return true;
    } catch (error) {
      assertWorkspaceOperationCurrent();
      process.stderr.write('Local mirror seed skipped (' + candidate + '): ' + (error?.message || String(error)) + '\n');
    }
  }
  return false;
}
async function clearSeedRef() {
  if (!(await git(['--git-dir', cache, 'for-each-ref', '--count=1', SEED_REF]))) return;
  await git(['--git-dir', cache, 'update-ref', '-d', SEED_REF], 'clear-seed-ref');
}
`;
