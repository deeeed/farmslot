// onboarding/pack-files.ts: the three copies of a pack an update compares. The installed base is a
// snapshot kept beside the pack clones; it exists for archives and plain directories too.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { resolvePackCheckoutDir } from '@farmslot/protocol/node/farmslot-home';
import { listPackOwnedEntries } from '@farmslot/protocol/node/pack-portability';
import { ORCHESTRATOR_TASK_DIR, parseProjectRequires } from '@farmslot/slot-config';

import {
  expandPackVars,
  hashPackDir,
  type PackJson,
  type PackProject,
  projectName,
} from './pack.js';
import {
  type ComparedFile,
  compareTrees,
  isJsonObject,
  mergeProjectJson,
  type PackContent,
  type PackTree,
} from './pack-compare.js';
import { AddError } from './pack-error.js';
import type { PackState, Workspace } from './workspace.js';

/** Hand-curated project learnings: the farm's notes, not pack content. */
export const LEARNINGS_DIR = 'learnings';
/**
 * Dirs the farm writes inside a project: the gateway's run task root (every run's retained task
 * inputs and evidence) and the learnings.
 */
export const FARM_DIRS = [ORCHESTRATOR_TASK_DIR, LEARNINGS_DIR];

export interface PackSnapshot {
  pack: PackJson;
  /** Pack-relative path to content. Each `project.json` is as installed, `repo_url` applied. */
  tree: PackTree;
}

const SYMLINK = 'symlink:';

/** The `project.json` bytes a project installs: the pack's, with pack.json's `repo_url` applied. */
function installedProjectJson(proj: PackProject, content: Buffer, ws: Workspace): Buffer {
  if (!proj.repo_url) return content;
  const projectJson = JSON.parse(content.toString('utf-8')) as Record<string, unknown>;
  projectJson.repo_url = expandPackVars(proj.repo_url, { workspace: ws.root });
  return Buffer.from(JSON.stringify(projectJson, null, 2) + '\n');
}

export function readPackSnapshot(packDir: string, pack: PackJson, ws: Workspace): PackSnapshot {
  const tree = new Map<string, PackContent>(
    listPackOwnedEntries(packDir).map(({ rel, content }) => [rel, content]),
  );
  for (const proj of pack.projects) {
    const file = `${proj.dir}/project.json`;
    const content = tree.get(file);
    if (Buffer.isBuffer(content)) tree.set(file, installedProjectJson(proj, content, ws));
  }
  return { pack, tree };
}

/** The part of `tree` under `dir`, keyed relative to it. */
export function subtree(tree: PackTree, dir: string): Map<string, PackContent> {
  const prefix = `${dir}/`;
  return new Map(
    [...tree].flatMap(([rel, content]) =>
      rel.startsWith(prefix) ? [[rel.slice(prefix.length), content] as const] : [],
    ),
  );
}

/** Relative paths of every file and link under `dir`, links not followed; `skip` prunes a path. */
function listTree(dir: string, skip: (rel: string) => boolean = () => false): string[] {
  const rels: string[] = [];
  const walk = (prefix: string): void => {
    for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name === '.git' || entry.name === 'node_modules' || skip(rel)) continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() || entry.isSymbolicLink()) rels.push(rel);
    }
  };
  if (existsSync(dir)) walk('');
  return rels;
}

function readTree(dir: string, rels: readonly string[] = listTree(dir)): Map<string, PackContent> {
  return new Map(
    rels.map((rel) => {
      const file = join(dir, rel);
      const link = lstatSync(file).isSymbolicLink();
      return [rel, link ? SYMLINK + readlinkSync(file) : readFileSync(file)];
    }),
  );
}

const installedRoot = (ws: Workspace) => join(ws.root, 'packs', '.installed');
const installedDir = (ws: Workspace, packName: string) => join(installedRoot(ws), packName);

function replaceTree(dir: string, tree: PackTree): void {
  const next = `${dir}.next`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  for (const [rel, content] of tree) {
    const file = join(next, rel);
    mkdirSync(dirname(file), { recursive: true });
    if (typeof content === 'string') symlinkSync(content.slice(SYMLINK.length), file);
    else writeFileSync(file, content);
  }
  rmSync(dir, { recursive: true, force: true });
  renameSync(next, dir);
}

/** Record what `projects` were just installed from. The rest of the pack goes under `pack/`. */
export function writeInstalledBase(
  ws: Workspace,
  packName: string,
  snapshot: PackSnapshot,
  projects: readonly PackProject[],
): void {
  const root = installedDir(ws, packName);
  const dirs = snapshot.pack.projects.map((proj) => `${proj.dir}/`);
  const packLevel = [...snapshot.tree].filter(([rel]) => !dirs.some((dir) => rel.startsWith(dir)));
  replaceTree(join(root, 'pack'), new Map(packLevel));
  for (const proj of projects) replaceTree(join(root, proj.dir), subtree(snapshot.tree, proj.dir));
}

/**
 * What a pack was installed from. Installs older than the snapshot use the pack clone when its
 * content still hashes to the recorded value; otherwise the base is unknown.
 */
export function readInstalledBase(
  ws: Workspace,
  packName: string,
  state: PackState | undefined,
): PackSnapshot | undefined {
  if (!state) return undefined;
  const root = installedDir(ws, packName);
  const packFile = join(root, 'pack', 'pack.json');
  if (existsSync(packFile)) {
    const tree = readTree(join(root, 'pack'));
    for (const [rel, content] of readTree(join(root, 'projects')))
      tree.set(`projects/${rel}`, content);
    return { pack: JSON.parse(readFileSync(packFile, 'utf-8')) as PackJson, tree };
  }
  const checkout = resolvePackCheckoutDir(ws.root, state.source);
  if (
    !state.hash ||
    !existsSync(join(checkout, 'pack.json')) ||
    hashPackDir(checkout) !== state.hash
  )
    return undefined;
  return readPackSnapshot(
    checkout,
    JSON.parse(readFileSync(join(checkout, 'pack.json'), 'utf-8')) as PackJson,
    ws,
  );
}

const replacingMarker = (ws: Workspace, name: string) =>
  join(installedRoot(ws), `.replacing-${name}`);

/** While the marker exists, a file missing from the project was not deleted by the operator. */
export function markProjectReplacing(ws: Workspace, name: string): () => void {
  mkdirSync(installedRoot(ws), { recursive: true });
  writeFileSync(replacingMarker(ws, name), '');
  return () => rmSync(replacingMarker(ws, name), { force: true });
}

export const projectReplaceInterrupted = (ws: Workspace, name: string): boolean =>
  existsSync(replacingMarker(ws, name));

/** Which of `rels` the pack's own `.gitignore` files ignore, also for a pack that is not a clone. */
export function ignoredByPack(packDir: string, rels: readonly string[]): Set<string> {
  if (rels.length === 0) return new Set();
  const gitDir = mkdtempSync(join(tmpdir(), 'pack-ignore-'));
  try {
    const init = spawnSync('git', ['init', '--bare', '--quiet', gitDir], { encoding: 'utf-8' });
    if (init.status !== 0) throw new AddError(`cannot read pack ignore rules: ${init.stderr}`);
    const result = spawnSync(
      'git',
      [
        ...['--git-dir', gitDir, '--work-tree', packDir, '-c', 'core.excludesfile=/dev/null'],
        ...['check-ignore', '--no-index', '-z', '--stdin'],
      ],
      { cwd: packDir, input: rels.join('\0'), encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 },
    );
    // 0: some are ignored; 1: none are.
    if (result.status !== 0 && result.status !== 1)
      throw new AddError(`cannot read pack ignore rules: ${result.stderr}`);
    return new Set(result.stdout.split('\0').filter(Boolean));
  } finally {
    rmSync(gitDir, { recursive: true, force: true });
  }
}

export function requiredFiles(projectJson: PackContent | undefined): string[] {
  if (!Buffer.isBuffer(projectJson)) return [];
  const { requires } = parseProjectRequires(
    (JSON.parse(projectJson.toString('utf-8')) as { requires?: unknown }).requires,
  );
  return (requires?.files ?? []).map((file) => file.path.replace(/^\.\//, ''));
}

/** Which local changes the pack may replace. */
export interface OverwritePolicy {
  file: (project: string, rel: string) => boolean;
  /** Also replace settings made in Command Center when the pack changed the same ones. */
  settings: boolean;
}
/** `project add`: the pack wins and the replaced files are backed up; settings stay. */
export const PACK_WINS: OverwritePolicy = { file: () => true, settings: false };

/** How one project directory takes new pack content. */
export interface ProjectResolution {
  files: ComparedFile[];
  keep: string[];
  drop: string[];
  projectJson: Buffer;
  /** `projectJson` differs from what the pack ships. */
  customized: boolean;
  /** Dotted `project.json` keys whose local value stays. */
  keptKeys: string[];
  /** The local copy as compared, without operator-owned files. */
  local: PackTree;
}

function parseLocalJson(content: PackContent | undefined): Record<string, unknown> | undefined {
  if (!Buffer.isBuffer(content)) return undefined;
  try {
    const parsed: unknown = JSON.parse(content.toString('utf-8'));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch (error) {
    // An unparseable installed copy has no settings to keep; it is reported and backed up whole.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function resolveProjectJson(
  base: PackContent | undefined,
  local: PackContent | undefined,
  upstream: Buffer,
  overwrite: { file: boolean; settings: boolean },
): Pick<ProjectResolution, 'projectJson' | 'customized' | 'keptKeys'> & { file?: ComparedFile } {
  const asShipped = { projectJson: upstream, customized: false, keptKeys: [] };
  const rel = 'project.json';
  if (local === undefined) return { ...asShipped, file: { rel, change: 'add' } };
  const theirs = JSON.parse(upstream.toString('utf-8')) as Record<string, unknown>;
  const mine = parseLocalJson(local);
  if (!mine) return { ...asShipped, file: { rel, change: 'conflict' } };
  const merge = mergeProjectJson(parseLocalJson(base), mine, theirs, {
    overwrite: overwrite.file,
    overwriteSettings: overwrite.settings,
  });
  const customized = !isDeepStrictEqual(merge.value, theirs);
  const keys = [...new Set([...merge.conflicts, ...merge.kept])];
  const change =
    merge.conflicts.length > 0
      ? 'conflict'
      : isDeepStrictEqual(merge.value, mine)
        ? 'keep-local'
        : 'edit';
  return {
    projectJson: customized ? Buffer.from(JSON.stringify(merge.value, null, 2) + '\n') : upstream,
    customized,
    keptKeys: merge.kept,
    ...(isDeepStrictEqual(mine, theirs)
      ? {}
      : { file: { rel, change, ...(keys.length > 0 ? { keys } : {}) } }),
  };
}

/**
 * Compare one installed project with new pack content. `packDir` supplies the ignore rules; files
 * the pack ignores or declares in `requires.files` are the operator's and are never candidates.
 */
export function resolveProject(
  proj: PackProject,
  packDir: string,
  ws: Workspace,
  base: PackSnapshot | undefined,
  upstream: PackSnapshot,
  overwrite: OverwritePolicy = PACK_WINS,
): ProjectResolution {
  const name = projectName(proj);
  const theirs = subtree(upstream.tree, proj.dir);
  const shippedJson = theirs.get('project.json');
  if (!Buffer.isBuffer(shippedJson))
    throw new AddError(`pack ${upstream.pack.name} ships ${proj.dir}/project.json as a link`);
  const known = base && subtree(base.tree, proj.dir);
  const was = known?.has('project.json') ? known : undefined;
  const dest = join(ws.projectsDir, name);
  const required = new Set(requiredFiles(shippedJson));
  const present = listTree(dest, (rel) => FARM_DIRS.includes(rel)).filter(
    (rel) => !required.has(rel),
  );
  const extras = present.filter((rel) => !theirs.has(rel) && !was?.has(rel));
  const ignoredPaths = ignoredByPack(
    packDir,
    extras.map((rel) => `${proj.dir}/${rel}`),
  );
  const ignored = new Set(extras.filter((rel) => ignoredPaths.has(`${proj.dir}/${rel}`)));
  for (const tree of [theirs, was])
    for (const rel of [...(tree?.keys() ?? [])])
      if (required.has(rel) || FARM_DIRS.includes(rel.split('/')[0])) tree?.delete(rel);
  // Ignored files can be large (run output), so only compared files are read.
  const mine = readTree(
    dest,
    present.filter((rel) => !ignored.has(rel)),
  );
  if (was && projectReplaceInterrupted(ws, name))
    for (const [rel, content] of was) if (!mine.has(rel)) mine.set(rel, content);
  const trees = compareTrees(was, mine, theirs, (rel) => overwrite.file(name, rel));
  const json = resolveProjectJson(was?.get('project.json'), mine.get('project.json'), shippedJson, {
    file: overwrite.file(name, 'project.json'),
    settings: overwrite.settings,
  });
  return {
    files: [...(json.file ? [json.file] : []), ...trees.files],
    // Ignored files registration cannot see for itself: a pack that is not a clone has no Git index.
    keep: [...trees.keep, ...ignored],
    drop: trees.drop,
    projectJson: json.projectJson,
    customized: json.customized,
    keptKeys: json.keptKeys,
    local: mine,
  };
}
