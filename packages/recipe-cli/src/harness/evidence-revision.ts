// The revision a finished run proves, from what the runner observed rather than what a caller types.
import fs from 'node:fs';
import path from 'node:path';

import { type EvidenceReviewBundle, isRecord } from '@farmslot/protocol';

import { gitOriginUrl, readGit } from './git-read.js';

/** `git@host:owner/name.git` or `scheme://host/owner/name`; a local path names no repository. */
const REMOTE =
  /^(?:[^@/]+@[^:/]+:|[a-z+]+:\/\/[^/]+\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u;
const DEFAULT_BRANCHES = ['origin/HEAD', 'origin/main', 'origin/master'];

function refuse(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

function mergeBase(root: string, head: string): string | undefined {
  for (const branch of DEFAULT_BRANCHES) {
    try {
      return readGit(root, ['merge-base', head, branch]).toString('utf8').trim();
    } catch (error) {
      // Git exits non-zero when this remote has no such branch; a missing git is a real failure.
      if (typeof (error as { status?: unknown }).status !== 'number') throw error;
    }
  }
  return undefined;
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
  const headSha = given.head ?? summary.sourceCommit;
  return {
    name:
      given.repo ??
      REMOTE.exec(gitOriginUrl(root))?.[1] ??
      refuse('EVIDENCE_REVISION_UNKNOWN', 'No owner/name in the origin remote. Pass --repo.'),
    baseSha:
      given.base ??
      mergeBase(root, headSha) ??
      refuse('EVIDENCE_REVISION_UNKNOWN', 'No default branch on the origin remote. Pass --base.'),
    headSha,
  };
}
