// onboarding/pack-stage.ts: new pack content waits in a staging directory until it is validated and
// accepted; installing it then uses exactly that content.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import type { PackOrigin } from '@farmslot/protocol';
import {
  farmslotHome,
  isGitPackSource,
  resolvePackCheckoutDir,
} from '@farmslot/protocol/node/farmslot-home';

import type { CloneStdio } from './clone-progress.js';
import { AddError, PackOperationError } from './pack-error.js';
import {
  directoryCommits,
  installPackRepository,
  movePath,
  type PackCommits,
  stagePackRepository,
} from './pack-git.js';
import { packSourceUrl } from './pack-source.js';
import type { PackState, Workspace } from './workspace.js';

export interface StagedPack {
  /** What `state.json` records: a Git URL or an absolute directory. */
  source: string;
  /** The content under review. A directory source is its own staging. */
  dir: string;
  /** Where the pack lives once installed, and where its hooks run. */
  checkout: string;
  origin: PackOrigin;
  commits?: PackCommits;
}

const STAGING_TTL_MS = 24 * 60 * 60 * 1000;

export const packStagingRoot = (): string => join(farmslotHome(), 'state', 'pack-staging');

/** A private directory for one operation. Leftovers of operations that never finished are swept. */
export function openStaging(operationId: string = randomUUID()): string {
  const root = packStagingRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(root)) {
    const stat = statSync(join(root, entry), { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > STAGING_TTL_MS)
      rmSync(join(root, entry), { recursive: true, force: true });
  }
  const dir = join(root, operationId);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** Fetch or locate a Git or directory pack. `staging` is an empty directory of this operation. */
export function stagePackSource(
  source: string,
  ref: string | undefined,
  ws: Workspace,
  staging: string,
  stdio: CloneStdio = 'inherit',
  info?: (message: string) => void,
): StagedPack {
  const installedAt = new Date().toISOString();
  if (!isGitPackSource(source)) {
    const dir = resolve(source);
    if (!existsSync(dir))
      throw new AddError(`pack source not found: ${dir} (expected a local directory or git URL)`);
    if (ref !== undefined)
      throw new PackOperationError(
        'REF_MISSING',
        'a ref needs a Git URL; check out the ref in the directory instead',
      );
    const commits = directoryCommits(dir);
    const origin: PackOrigin = {
      kind: 'directory',
      ...(commits ? { installedSha: commits.sha } : {}),
      ...(commits?.submodules.length ? { submodules: commits.submodules } : {}),
      installedAt,
      autoCheckUpdates: false,
    };
    return { source: dir, dir, checkout: dir, origin };
  }
  const sourceUrl = packSourceUrl(source);
  const dir = join(staging, 'pack');
  const checkout = resolvePackCheckoutDir(ws.root, source);
  const commits = stagePackRepository(source, ref, dir, checkout, stdio, info);
  const origin: PackOrigin = {
    kind: 'git',
    sourceUrl,
    ...(ref !== undefined ? { ref } : {}),
    installedSha: commits.sha,
    ...(commits.submodules.length > 0 ? { submodules: commits.submodules } : {}),
    installedAt,
    autoCheckUpdates: false,
  };
  return { source, dir, checkout, origin, commits };
}

/** Make the staged content the pack's checkout. */
export function installStagedPack(
  staged: StagedPack,
  ws: Workspace,
  info: (message: string) => void,
): void {
  if (staged.dir === staged.checkout) return;
  if (staged.commits) {
    installPackRepository(staged.dir, staged.checkout, staged.commits, info);
    return;
  }
  if (existsSync(staged.checkout)) {
    // An archive has no history to recover edits from, so the previous copy stays until the next one.
    const previous = join(ws.root, 'packs', `.previous-${basename(staged.checkout)}`);
    rmSync(previous, { recursive: true, force: true });
    movePath(staged.checkout, previous);
    info(`moved the previous copy of this pack to ${previous}`);
  }
  movePath(staged.dir, staged.checkout);
}

/** The `state.json` origin after an install. Partly installed content keeps the older record. */
export function nextOrigin(
  previous: PackState | undefined,
  staged: StagedPack,
  complete: boolean,
  autoCheckUpdates?: boolean,
): Pick<PackState, 'origin'> {
  const before = previous?.origin;
  if (!complete) return before ? { origin: before } : {};
  const unchanged =
    before?.installedSha !== undefined &&
    before.installedSha === staged.origin.installedSha &&
    JSON.stringify(before.submodules) === JSON.stringify(staged.origin.submodules);
  return {
    origin: {
      ...staged.origin,
      ...(unchanged ? { installedAt: before.installedAt } : {}),
      autoCheckUpdates: autoCheckUpdates ?? before?.autoCheckUpdates ?? false,
    },
  };
}
