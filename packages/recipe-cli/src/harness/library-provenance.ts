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
import { preparedSourceValueAsync, withoutPreparedSourceWitness } from '@farmslot/recipe-runner';

import { countCallWork } from './call-timings.js';
import type { HarnessContext } from './context-state.js';
import {
  inputSourceSnapshot,
  sourceIsDirty,
  type SourceProvenanceSnapshot,
} from './execution-provenance.js';
import { gitReadArgs, gitReadEnv, gitTopLevel, readHeadCommit } from './git-read.js';
import { isPathWithin } from './paths.js';

const execFileAsync = promisify(execFile);

type BoundLibrary = RecipeConformanceSource & { name: string; path?: string };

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

const attestations = new WeakMap<HarnessContext, ReadonlyMap<string, string>>();

/** Keeps the commit of each source root Farmslot materialized for a context, which has no `.git`. */
export function recordAttestedSources(
  context: HarnessContext,
  commits: ReadonlyMap<string, string>,
): void {
  attestations.set(context, commits);
}

const segments = (outer: string, inner: string) => path.relative(outer, inner).split(path.sep);

function attestedRevision(context: HarnessContext, root: string): string | undefined {
  for (const [source, commit] of attestations.get(context) ?? [])
    // A package installed inside the source is not part of its commit.
    if (isPathWithin(source, root) && !segments(source, root).includes('node_modules'))
      return commit;
  return undefined;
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

/** The outermost directory whose manifest can version `root`, never the application around it. */
function owningPackageRoot(root: string, providerPackageRoot: string): string {
  const parts = root.split(path.sep);
  const installed = parts.lastIndexOf('node_modules');
  if (installed >= 0 && parts[installed + 1])
    return parts
      .slice(0, installed + (parts[installed + 1]!.startsWith('@') ? 3 : 2))
      .join(path.sep);
  return isPathWithin(providerPackageRoot, root) ? fs.realpathSync(providerPackageRoot) : root;
}

function owningPackageRevision(root: string, providerPackageRoot: string): string | undefined {
  const outermost = owningPackageRoot(root, providerPackageRoot);
  for (let directory = root; ; directory = path.dirname(directory)) {
    const revision = packageRevision(directory);
    if (revision || directory === outermost || directory === path.dirname(directory))
      return revision;
  }
}

/**
 * The revision each library is pinned from, read at its source: the commit Farmslot materialized,
 * the checkout's commit, or the package that contains an untracked source, never the commit of
 * the repository around it. A plain directory has no revision and is left out; its binding still
 * records its fingerprint.
 */
export async function libraryRevisions(
  libraries: readonly BoundLibrary[],
  context: HarnessContext,
  providerPackageRoot: string,
): Promise<RecipeLibraryRevision[]> {
  const revisions = await Promise.all(
    libraries.map(async (library): Promise<RecipeLibraryRevision | undefined> => {
      if (!library.path) return undefined;
      const { name } = library;
      const root = fs.realpathSync(library.path);
      const attested = attestedRevision(context, root);
      if (attested) return { name, revision: attested, dirty: false };
      const git = await gitLibraryProvenance(root, library);
      if (git.revision) return { name, revision: git.revision, dirty: git.dirty === true };
      const revision = owningPackageRevision(root, providerPackageRoot);
      return revision ? { name, revision, dirty: false } : undefined;
    }),
  );
  return revisions.filter((entry) => entry !== undefined);
}

/**
 * Whether a library's source changed after its identity was read. Its revision was read then too,
 * so it may not name the bytes copied since.
 */
export function librarySourceMoved(library: BoundLibrary, excludedRoots: string[]): boolean {
  if (!library.path) return false;
  const root = library.path;
  const current = withoutPreparedSourceWitness(() => inputSourceSnapshot(root, excludedRoots));
  return current.head !== library.head || current.sourceFingerprint !== library.sourceFingerprint;
}
