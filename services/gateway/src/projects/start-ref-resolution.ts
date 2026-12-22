import type { ExecResult } from '@farmslot/protocol';

import { shellQuote } from '../core/tmux.js';

const MIN_SHORT_SHA_LENGTH = 7;
const MAX_START_REF_LENGTH = 200;

export interface StartRefResolution {
  requestedRef: string;
  resolvedSha: string;
  resolvedAt: string;
}

export type StartRefExec = (
  command: string,
) => Promise<Pick<ExecResult, 'stdout' | 'stderr' | 'exitCode'>>;

export function sanitizeStartRef(input: string): string {
  const ref = input.trim();
  if (!ref) throw new Error('startRef is required when provided');
  if (ref.length > MAX_START_REF_LENGTH) throw new Error('startRef is too long');
  if (/[\s\0-\x1f\x7f]/.test(ref))
    throw new Error('startRef must not contain whitespace or control characters');
  if (
    ref.includes('..') ||
    ref.includes('@{') ||
    /[\^:\\]/.test(ref) ||
    ref.startsWith('-') ||
    /[;&|`$<>(){}[\]*?!'"~]/.test(ref)
  ) {
    throw new Error(`Invalid startRef syntax: ${ref}`);
  }
  if (ref.startsWith('/') || ref.endsWith('/') || ref.includes('//')) {
    throw new Error(`Invalid startRef syntax: ${ref}`);
  }
  return ref;
}

function isShaLike(ref: string): boolean {
  return /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i.test(ref) && ref.length >= MIN_SHORT_SHA_LENGTH;
}

function startRefCandidateRefs(ref: string, remote = 'origin'): string[] {
  if (isShaLike(ref)) return [];
  if (ref.startsWith(`refs/remotes/${remote}/`)) return [ref];
  if (ref.startsWith(`${remote}/`)) return [`refs/remotes/${ref}`];
  if (ref.startsWith('refs/heads/'))
    return [`refs/remotes/${remote}/${ref.slice('refs/heads/'.length)}`];
  if (ref.startsWith('refs/tags/')) return [];
  return [`refs/remotes/${remote}/${ref}`];
}

function shouldResolveFetchedRemoteTag(ref: string, remote = 'origin'): boolean {
  if (isShaLike(ref)) return false;
  if (ref.startsWith('refs/tags/')) return true;
  if (ref.startsWith('refs/heads/')) return false;
  if (ref.startsWith('refs/remotes/')) return false;
  if (ref.startsWith(`${remote}/`)) return false;
  return true;
}

export const __startRefResolutionTest = {
  isShaLike,
  startRefCandidateRefs,
  shouldResolveFetchedRemoteTag,
};

async function resolveFetchedRemoteTag(
  repo: string,
  exec: StartRefExec,
  requestedRef: string,
  remote: string,
): Promise<string | null> {
  const tagName = requestedRef.startsWith('refs/tags/')
    ? requestedRef.slice('refs/tags/'.length)
    : requestedRef;
  const query = `refs/tags/${tagName}^{}`;
  const peeled = await runGit(
    repo,
    exec,
    `git ls-remote --exit-code --tags ${shellQuote(remote)} ${shellQuote(query)}`,
  );
  if (peeled.exitCode === 0 && peeled.stdout.trim()) {
    return peeled.stdout.trim().split(/\s+/)[0];
  }
  const direct = await runGit(
    repo,
    exec,
    `git ls-remote --exit-code --tags ${shellQuote(remote)} ${shellQuote(`refs/tags/${tagName}`)}`,
  );
  if (direct.exitCode === 0 && direct.stdout.trim()) {
    return direct.stdout.trim().split(/\s+/)[0];
  }
  return null;
}

async function runGit(
  repo: string,
  exec: StartRefExec,
  command: string,
): Promise<Pick<ExecResult, 'stdout' | 'stderr' | 'exitCode'>> {
  return exec(`cd ${shellQuote(repo)} && ${command}`);
}

async function fetchedRemoteTagCommitishes(
  repo: string,
  exec: StartRefExec,
  remote: string,
): Promise<string[]> {
  const tags = await runGit(repo, exec, `git ls-remote --tags ${shellQuote(remote)}`);
  if (tags.exitCode !== 0) {
    throw new Error(
      `startRef remote tag scan failed: ${tags.stderr.slice(-200) || tags.stdout.slice(-200)}`,
    );
  }
  return [
    ...new Set(
      tags.stdout
        .split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter((parts) => parts.length === 2 && /^refs\/tags\//.test(parts[1]))
        .map((parts) => parts[0])
        .filter(Boolean),
    ),
  ];
}

function remoteTrackingRefFromHeadRef(headRef: string, remote: string): string {
  return `refs/remotes/${remote}/${headRef.slice('refs/heads/'.length)}`;
}

function headRefFromRemoteTrackingRef(remoteRef: string, remote: string): string | null {
  const prefix = `refs/remotes/${remote}/`;
  if (!remoteRef.startsWith(prefix)) return null;
  return `refs/heads/${remoteRef.slice(prefix.length)}`;
}

async function remoteHeadExists(
  repo: string,
  exec: StartRefExec,
  headRef: string,
  remote: string,
): Promise<boolean> {
  const head = await runGit(
    repo,
    exec,
    `git ls-remote --exit-code --heads ${shellQuote(remote)} ${shellQuote(headRef)}`,
  );
  return head.exitCode === 0 && head.stdout.trim().length > 0;
}

async function fetchRemoteHead(
  repo: string,
  exec: StartRefExec,
  headRef: string,
  remote: string,
): Promise<string> {
  const remoteTrackingRef = remoteTrackingRefFromHeadRef(headRef, remote);
  const fetch = await runGit(
    repo,
    exec,
    `git fetch --no-tags ${shellQuote(remote)} ${shellQuote(`+${headRef}:${remoteTrackingRef}`)}`,
  );
  if (fetch.exitCode !== 0) {
    throw new Error(
      `git fetch ${remote} ${headRef} for startRef failed: ${fetch.stderr.slice(-200) || fetch.stdout.slice(-200)}`,
    );
  }
  const show = await runGit(
    repo,
    exec,
    `git show-ref --verify --hash ${shellQuote(remoteTrackingRef)}`,
  );
  if (show.exitCode !== 0 || !show.stdout.trim()) {
    throw new Error(`startRef fetched remote head did not materialize locally: ${headRef}`);
  }
  return show.stdout.trim();
}

async function fetchRemoteCommitish(
  repo: string,
  exec: StartRefExec,
  commitish: string,
  remote: string,
): Promise<void> {
  // Fetch the exact commit-ish instead of mirroring every remote branch/tag.
  // Some repositories have historical refs that differ only by case, which can
  // make an all-head refspec fail on case-insensitive filesystems. A direct
  // remote fetch still rejects local-only objects while avoiding unrelated ref
  // namespace collisions.
  const fetch = await runGit(
    repo,
    exec,
    `git fetch --no-tags ${shellQuote(remote)} ${shellQuote(commitish)}`,
  );
  if (fetch.exitCode !== 0) {
    throw new Error(
      `git fetch ${remote} ${commitish} for startRef failed: ${fetch.stderr.slice(-200) || fetch.stdout.slice(-200)}`,
    );
  }
}

async function verifyCommitish(
  repo: string,
  exec: StartRefExec,
  commitish: string,
): Promise<string> {
  const verifyArg = `${commitish}^{commit}`;
  const verify = await runGit(repo, exec, `git cat-file -e ${shellQuote(verifyArg)}`);
  if (verify.exitCode !== 0) {
    throw new Error(`startRef does not resolve to a commit: ${commitish}`);
  }
  const full = await runGit(repo, exec, `git rev-parse --verify ${shellQuote(verifyArg)}`);
  if (full.exitCode !== 0) {
    throw new Error(`startRef commit normalization failed: ${commitish}`);
  }
  return full.stdout.trim();
}

/**
 * Whether the history of any branch the remote advertises contains `sha`. A
 * frozen QA range head is an older commit of a release branch that has since
 * moved and that the slot does not track, so neither local refs nor branch
 * tips show it. Only commit objects of the advertised tips are fetched, into a
 * throwaway repository: no ref is written to the slot clone (case-colliding
 * names on macOS) and the clone never becomes a partial clone.
 */
async function advertisedHeadHistoryContains(
  repo: string,
  exec: StartRefExec,
  sha: string,
  remote: string,
): Promise<boolean> {
  const scratch = '"$tmp/repo"';
  const script = [
    `url=$(git remote get-url ${shellQuote(remote)})`,
    'tmp=$(mktemp -d "${TMPDIR:-/tmp}/farmslot-start-ref.XXXXXX")',
    `trap 'rm -rf "$tmp"' EXIT`,
    // zsh skips the EXIT trap when a signal ends the subshell; exit through it.
    `trap 'exit 143' TERM INT HUP`,
    `git ls-remote --heads ${shellQuote(remote)} > "$tmp/heads"`,
    `awk '{print $1}' "$tmp/heads" | sort -u > "$tmp/tips"`,
    `{ [ -s "$tmp/tips" ] || { echo absent; exit 0; }; }`,
    `git init -q --bare ${scratch}`,
    `git -C ${scratch} config remote.origin.url "$url"`,
    `git -C ${scratch} config remote.origin.promisor true`,
    `git -C ${scratch} config remote.origin.partialclonefilter tree:0`,
    `git -C ${scratch} config extensions.partialClone origin`,
    `git -C ${scratch} fetch -q --no-tags --no-write-fetch-head --filter=tree:0 --stdin origin < "$tmp/tips"`,
    `git -C ${scratch} rev-list --stdin < "$tmp/tips" > "$tmp/commits"`,
    `{ if grep -qx ${shellQuote(sha)} "$tmp/commits"; then echo contained; else echo absent; fi; }`,
  ].join(' && ');
  const result = await runGit(repo, exec, `(${script})`);
  const verdict = result.stdout.trim().split('\n').at(-1);
  if (result.exitCode !== 0 || (verdict !== 'contained' && verdict !== 'absent')) {
    throw new Error(
      `startRef remote branch history scan failed: ${result.stderr.slice(-200) || result.stdout.slice(-200)}`,
    );
  }
  return verdict === 'contained';
}

async function assertReachableFromKnownRemote(
  repo: string,
  exec: StartRefExec,
  sha: string,
  remote: string,
): Promise<void> {
  // Do not fetch every remote branch into the slot clone: case-colliding refs
  // on macOS can make all-head refspecs fail even when the requested commit is
  // valid. Existing remote-tracking refs, advertised heads, the advertised
  // branches' commit history, and advertised tag commitishes reject local-only
  // objects while supporting newly published PR heads, older commits of moved
  // branches and release/tag-only SHAs after the exact SHA is fetched above.
  const containingRefs = await runGit(
    repo,
    exec,
    `git for-each-ref --contains ${shellQuote(sha)} --format=${shellQuote('%(refname)')} ${shellQuote(`refs/remotes/${remote}`)}`,
  );
  if (containingRefs.exitCode !== 0) {
    throw new Error(
      `startRef local remote ref scan failed: ${containingRefs.stderr.slice(-200) || containingRefs.stdout.slice(-200)}`,
    );
  }
  if (containingRefs.stdout.trim()) return;
  const remoteHeads = await runGit(repo, exec, `git ls-remote --heads ${shellQuote(remote)}`);
  if (remoteHeads.exitCode !== 0) {
    throw new Error(
      `startRef remote head scan failed: ${remoteHeads.stderr.slice(-200) || remoteHeads.stdout.slice(-200)}`,
    );
  }
  if (remoteHeads.stdout.split('\n').some((line) => line.split(/\s+/, 1)[0] === sha)) return;
  let historyScanFailure = '';
  try {
    if (await advertisedHeadHistoryContains(repo, exec, sha, remote)) return;
  } catch (error) {
    // Tags still settle a tag-only commit when the history fetch fails or times out.
    historyScanFailure = ` (${(error as Error).message})`;
  }
  for (const tagCommitish of await fetchedRemoteTagCommitishes(repo, exec, remote)) {
    const tagCommit = `${tagCommitish}^{commit}`;
    const contains = await runGit(
      repo,
      exec,
      `git merge-base --is-ancestor ${shellQuote(sha)} ${shellQuote(tagCommit)}`,
    );
    if (contains.exitCode === 0) return;
  }
  throw new Error(
    `startRef commit '${sha}' is not reachable from fetched ${remote} refs/tags${historyScanFailure}`,
  );
}

export async function resolveStartRefInRepo(args: {
  repo: string;
  requestedRef: string;
  exec: StartRefExec;
  remote?: string;
}): Promise<StartRefResolution> {
  const requestedRef = sanitizeStartRef(args.requestedRef);
  const remote = args.remote ?? 'origin';

  let resolvedSha: string;
  if (isShaLike(requestedRef)) {
    await fetchRemoteCommitish(args.repo, args.exec, requestedRef, remote);
    resolvedSha = await verifyCommitish(args.repo, args.exec, requestedRef);
    await assertReachableFromKnownRemote(args.repo, args.exec, resolvedSha, remote);
  } else {
    const candidates = startRefCandidateRefs(requestedRef, remote);
    const matches: Array<{ ref: string; sha: string }> = [];
    for (const candidate of candidates) {
      const headRef = headRefFromRemoteTrackingRef(candidate, remote);
      if (!headRef || !(await remoteHeadExists(args.repo, args.exec, headRef, remote))) continue;
      const sha = await fetchRemoteHead(args.repo, args.exec, headRef, remote);
      matches.push({ ref: candidate, sha });
    }
    if (shouldResolveFetchedRemoteTag(requestedRef, remote)) {
      const remoteTagSha = await resolveFetchedRemoteTag(
        args.repo,
        args.exec,
        requestedRef,
        remote,
      );
      if (remoteTagSha) {
        await fetchRemoteCommitish(args.repo, args.exec, remoteTagSha, remote);
        matches.push({
          ref: `refs/tags/${requestedRef.replace(/^refs\/tags\//, '')}`,
          sha: remoteTagSha,
        });
      }
    }
    if (matches.length === 0) {
      throw new Error(
        `startRef '${requestedRef}' was not found on fetched ${remote} branches/tags`,
      );
    }
    const uniqueShas = [...new Set(matches.map((match) => match.sha))];
    if (matches.length > 1 && uniqueShas.length > 1) {
      throw new Error(`startRef '${requestedRef}' is ambiguous between fetched remote refs/tags`);
    }
    // Multiple names that resolve to the same commit are safe: the replay base
    // is commit-addressed after this point, so branch/tag spelling no longer
    // affects the prepared workspace.
    resolvedSha = await verifyCommitish(args.repo, args.exec, uniqueShas[0]);
  }

  return {
    requestedRef,
    resolvedSha,
    resolvedAt: new Date().toISOString(),
  };
}

/**
 * The commit a start ref names now, read without fetching or changing anything in `repo`, or
 * undefined when that cannot be told: an abbreviated commit the checkout does not have, a ref
 * origin does not list, or names that disagree. Prepare still resolves the ref for real.
 */
export async function peekStartRefCommit(args: {
  repo: string;
  requestedRef: string;
  exec: StartRefExec;
}): Promise<string | undefined> {
  const ref = sanitizeStartRef(args.requestedRef);
  if (isShaLike(ref)) {
    const found = await runGit(
      args.repo,
      args.exec,
      `git rev-parse --verify --quiet ${shellQuote(`${ref}^{commit}`)}`,
    );
    return found.exitCode === 0 ? found.stdout.trim() : undefined;
  }
  const heads = startRefCandidateRefs(ref).flatMap(
    (candidate) => headRefFromRemoteTrackingRef(candidate, 'origin') ?? [],
  );
  const tag = shouldResolveFetchedRemoteTag(ref)
    ? `refs/tags/${ref.replace(/^refs\/tags\//, '')}`
    : undefined;
  const names = [...heads, ...(tag ? [tag, `${tag}^{}`] : [])];
  const listed = await runGit(
    args.repo,
    args.exec,
    `git ls-remote origin ${names.map(shellQuote).join(' ')}`,
  );
  if (listed.exitCode !== 0) return undefined;
  const byName = new Map(
    listed.stdout.split('\n').map((line) => {
      const [sha, name] = line.trim().split(/\s+/);
      return [name, sha] as const;
    }),
  );
  // An annotated tag's own object is not a commit; its peeled entry is.
  const commits = new Set(
    [
      ...heads.map((head) => byName.get(head)),
      tag && (byName.get(`${tag}^{}`) ?? byName.get(tag)),
    ].filter(Boolean),
  );
  return commits.size === 1 ? [...commits][0] : undefined;
}
