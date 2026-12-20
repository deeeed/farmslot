// The revision a finished run proves, from what the runner observed rather than what a caller types.
import fs from 'node:fs';
import path from 'node:path';

import { type EvidenceReviewBundle, isRecord } from '@farmslot/protocol';

import { gitOriginUrl, readGit } from './git-read.js';

/** `git@host:owner/name.git` or `scheme://host/owner/name`; a local path names no repository. */
const REMOTE =
  /^(?:[^@/]+@[^:/]+:|[a-z+]+:\/\/[^/]+\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u;
/** In full, because a local tag or branch may also be called `origin/main`. */
const DEFAULT_BRANCHES = ['HEAD', 'main', 'master'].map((name) => `refs/remotes/origin/${name}`);

function refuse(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** Git's answer, or undefined when it has none and exits non-zero; a missing git is a failure. */
function gitAnswer(root: string, args: readonly string[]): string | undefined {
  try {
    return readGit(root, args).toString('utf8').trim();
  } catch (error) {
    if (typeof (error as { status?: unknown }).status !== 'number') throw error;
    return undefined;
  }
}

/** Against the first default branch that exists, so an unrelated one never stands in for it. */
function mergeBase(root: string, head: string): string | undefined {
  for (const ref of DEFAULT_BRANCHES) {
    // Exact, unlike rev-parse, which falls back to a local tag of the same full name.
    const commit = gitAnswer(root, ['show-ref', '--verify', '--hash', ref]);
    if (commit) return gitAnswer(root, ['merge-base', head, commit]);
  }
  return undefined;
}

/** The runner looked before the first step; a step may have changed the source since. */
function assertSourceUnchanged(root: string, commit: string): void {
  const status = gitAnswer(root, [
    'status',
    '--porcelain=v2',
    '--branch',
    '--no-ahead-behind',
    '--untracked-files=no',
    '--ignore-submodules=none',
  ])?.split('\n');
  if (!status?.includes(`# branch.oid ${commit}`) || status.some((line) => !line.startsWith('# ')))
    refuse(
      'EVIDENCE_SOURCE_CHANGED',
      'The checkout no longer matches the commit this run started on. Commit or undo the changes and run the recipe again.',
    );
}

/** What the caller leaves out comes from the run: its commit, that checkout's origin and base. */
export function runEvidenceRevision(
  runDir: string,
  given: { repo?: string; base?: string; head?: string },
): Pick<EvidenceReviewBundle['repo'], 'name' | 'baseSha' | 'headSha'> {
  if (given.repo && given.base && given.head)
    return { name: given.repo, baseSha: given.base, headSha: given.head };
  const file = path.join(runDir, 'summary.json');
  if (!fs.existsSync(file))
    refuse('EVIDENCE_RUN_UNFINISHED', 'Only a finished run can be bundled.');
  const summary: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    !isRecord(summary) ||
    typeof summary.sourceCommit !== 'string' ||
    typeof summary.sourceRoot !== 'string'
  )
    return refuse(
      'EVIDENCE_REVISION_UNKNOWN',
      'The run recorded no Git commit. Pass --repo, --base and --head.',
    );
  if (!given.head && summary.sourceDirty !== false)
    refuse(
      'EVIDENCE_SOURCE_DIRTY',
      'The run used uncommitted changes, so it proves no commit. Commit them and run the recipe again.',
    );
  const root = path.resolve(fs.realpathSync(runDir), summary.sourceRoot);
  if (!given.head) assertSourceUnchanged(root, summary.sourceCommit);
  const headSha = given.head ?? summary.sourceCommit;
  return {
    name:
      given.repo ??
      REMOTE.exec(gitOriginUrl(root))?.[1] ??
      refuse('EVIDENCE_REVISION_UNKNOWN', 'No owner/name in the origin remote. Pass --repo.'),
    baseSha:
      given.base ??
      mergeBase(root, headSha) ??
      refuse(
        'EVIDENCE_REVISION_UNKNOWN',
        "No merge base with origin's default branch. Pass --base.",
      ),
    headSha,
  };
}
