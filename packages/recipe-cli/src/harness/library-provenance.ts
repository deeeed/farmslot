import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  isRecord,
  type RecipeConformanceSource,
  type RecipeLibraryRevision,
  type RecipeSourceProvenance,
} from '@farmslot/protocol';
import { preparedSourceValueAsync } from '@farmslot/recipe-runner';

import { countCallWork } from './call-timings.js';
import { sourceIsDirty, type SourceProvenanceSnapshot } from './execution-provenance.js';
import { gitReadArgs, gitReadEnv, gitTopLevel, readHeadCommit } from './git-read.js';
import { isPathWithin } from './paths.js';

const execFileAsync = promisify(execFile);

function readGitAsync(root: string, args: string[]) {
  countCallWork('git');
  return execFileAsync('git', gitReadArgs(['-C', root, ...args]), {
    encoding: 'utf8',
    env: gitReadEnv(),
    timeout: 5_000,
  });
}

export async function gitLibraryProvenance(
  root: string,
  snapshot?: SourceProvenanceSnapshot,
): Promise<Pick<RecipeSourceProvenance, 'revision' | 'dirty'>> {
  const key = { kind: 'library-metadata', snapshot };
  const decode = (
    value: unknown,
  ): Pick<RecipeSourceProvenance, 'revision' | 'dirty'> | undefined => {
    if (typeof value !== 'object' || value === null) return undefined;
    if ('revision' in value && typeof value.revision !== 'string') return undefined;
    if ('dirty' in value && typeof value.dirty !== 'boolean') return undefined;
    return {
      ...('revision' in value && typeof value.revision === 'string'
        ? { revision: value.revision }
        : {}),
      ...('dirty' in value && typeof value.dirty === 'boolean' ? { dirty: value.dirty } : {}),
    };
  };
  return preparedSourceValueAsync(
    root,
    key,
    () => freshGitLibraryProvenance(root, snapshot),
    decode,
  );
}

async function freshGitLibraryProvenance(
  root: string,
  snapshot?: SourceProvenanceSnapshot,
): Promise<Pick<RecipeSourceProvenance, 'revision' | 'dirty'>> {
  try {
    const { stdout: tracked } = await readGitAsync(root, ['ls-files', '--', '.']);
    if (!tracked.trim()) return {};
    if (snapshot) {
      return snapshot.head ? { revision: snapshot.head, dirty: sourceIsDirty(snapshot) } : {};
    }
    const topLevel = gitTopLevel(root);
    const head = topLevel ? readHeadCommit(topLevel) : undefined;
    const [revision, { stdout: status }] = await Promise.all([
      head ?? readGitAsync(root, ['rev-parse', 'HEAD']).then(({ stdout }) => stdout),
      readGitAsync(root, ['status', '--porcelain=v1', '--untracked-files=normal', '--', '.']),
    ]);
    const trimmedRevision = revision.trim();
    return trimmedRevision ? { revision: trimmedRevision, dirty: status.trim().length > 0 } : {};
  } catch {
    // A library may be a plain directory or an unavailable checkout; recipe
    // discovery still works and provenance remains explicitly absent.
    return {};
  }
}

function packageRevision(root: string): string | undefined {
  const file = path.join(root, 'package.json');
  if (!fs.existsSync(file)) return undefined;
  const manifest: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  return isRecord(manifest) &&
    typeof manifest.name === 'string' &&
    typeof manifest.version === 'string'
    ? `${manifest.name}@${manifest.version}`
    : undefined;
}

/**
 * The revision each library is pinned from, read at its source. A checkout names its commit; an
 * untracked source, such as one under node_modules, names its own package or the provider package
 * that bundles it, never the commit of the repository around it. A plain directory has no
 * revision and is left out; its binding still records its fingerprint.
 */
export async function libraryRevisions(
  libraries: readonly (RecipeConformanceSource & { name: string; path?: string })[],
  providerPackageRoot: string,
): Promise<RecipeLibraryRevision[]> {
  const revisions = await Promise.all(
    libraries.map(async (library): Promise<RecipeLibraryRevision | undefined> => {
      const { name, path: root } = library;
      if (!root) return undefined;
      const git = await gitLibraryProvenance(root, library);
      if (git.revision) return { name, revision: git.revision, dirty: git.dirty === true };
      const revision =
        packageRevision(root) ??
        (isPathWithin(providerPackageRoot, root)
          ? packageRevision(providerPackageRoot)
          : undefined);
      return revision ? { name, revision, dirty: false } : undefined;
    }),
  );
  return revisions.filter((entry) => entry !== undefined);
}
