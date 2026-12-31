// onboarding/pack-export.ts: turn an installed farm into a pack archive somebody else can import.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { scanForFloorSecrets } from '@farmslot/handoff/scrub';
import { resolvePackCheckoutDir } from '@farmslot/protocol/node/farmslot-home';
import { listPackOwnedEntries } from '@farmslot/protocol/node/pack-portability';

import { type PackJson, type PackProject, projectName, validatePackDir } from './pack.js';
import { readPackArchive, writePackEntries } from './pack-archive.js';
import { type ArchiveEntry, validateArchiveEntries } from './pack-archive-rules.js';
import { type ArchiveFormat, writePackArchive } from './pack-archive-write.js';
import type { PackContent } from './pack-compare.js';
import { PackOperationError } from './pack-error.js';
import {
  assertInstallable,
  ignoredByPack,
  installedPackDir,
  LEARNINGS_DIR,
  readInstalledBase,
  readPackSnapshot,
  requiredFiles,
} from './pack-files.js';
import { withoutUrlCredentials } from './pack-source.js';
import { readPool } from './pool-config.js';
import {
  type PackState,
  readState,
  type Workspace,
  workspacePoolDir,
  workspacePoolFile,
  type WorkspaceState,
} from './workspace.js';

export interface ExportOptions {
  /** Default `<pack>.tar.gz` in the current directory; the extension picks the format. */
  out?: string;
  /** Every project of the pack, with its pack-level hooks and files. */
  wholePack?: boolean;
  includeLearnings?: boolean;
}

export interface ExportResult {
  path: string;
  sha256: string;
  pack: string;
  projects: string[];
  files: string[];
  notes: string[];
}

function refuse(reason: string): never {
  throw new PackOperationError('EXPORT_REFUSED', `export refused: ${reason}`);
}

/** What the farm writes inside a project, wherever its pack forgot to ignore it. */
const FARM_WRITTEN = new Set(['tasks', 'runs', '.agent', '.pack-sync-backups']);

interface ExportSource {
  ws: Workspace;
  /** Where the pack's ignore rules are: its clone, or the installed copy when that is gone. */
  rulesDir: string | undefined;
  /** Paths the pack ships although its ignore rules match them. */
  shipped: ReadonlySet<string>;
  includeLearnings: boolean;
}

function toEntry(root: string, rel: string, path: string, content: PackContent): ArchiveEntry {
  return typeof content === 'string'
    ? { path, type: 'symlink', target: content.slice('symlink:'.length) }
    : { path, type: 'file', content, executable: (lstatSync(join(root, rel)).mode & 0o111) !== 0 };
}

/** Pack content of one installed project directory, without what belongs to this farm. */
function projectEntries(name: string, source: ExportSource): ArchiveEntry[] {
  const root = join(source.ws.projectsDir, name);
  if (!existsSync(join(root, 'project.json')))
    throw new PackOperationError('NOT_INSTALLED', `project '${name}' has no ${root}/project.json`);
  const owned = listPackOwnedEntries(root);
  const required = new Set(
    requiredFiles(owned.find(({ rel }) => rel === 'project.json')?.content, root),
  );
  const packPath = (rel: string) => `projects/${name}/${rel}`;
  // Registration copies only the project, so a rule at the pack root is missing from the copy and
  // a filled-in secret file would look like pack content.
  const ignored = source.rulesDir
    ? ignoredByPack(
        source.rulesDir,
        owned.map(({ rel }) => packPath(rel)),
      )
    : new Set<string>();
  return owned
    .filter(({ rel }) => {
      const top = rel.split('/')[0];
      if (required.has(rel) || FARM_WRITTEN.has(top)) return false;
      if (top === LEARNINGS_DIR && !source.includeLearnings) return false;
      return !ignored.has(packPath(rel)) || source.shipped.has(packPath(rel));
    })
    .map(({ rel, content }) => toEntry(root, rel, packPath(rel), content));
}

/**
 * A repository URL that works on another machine: no credentials, and a path inside this workspace
 * becomes `{{workspace}}`, which only pack.json expands.
 */
function portableRepoUrl(name: string, url: string, ws: Workspace): string {
  const clean = withoutUrlCredentials(url);
  const local = clean.replace(/^file:\/\//, '');
  if (local.startsWith(`${ws.root}/`)) return `{{workspace}}${local.slice(ws.root.length)}`;
  if (/^(?:[/~.]|[A-Za-z]:[\\/])/.test(local))
    refuse(
      `projects/${name}/project.json has the local repo_url ${clean}; set a URL other people can clone`,
    );
  return clean;
}

/** Move the project's repo URL to where the import reads it, and return its manifest entry. */
function exportProject(
  name: string,
  declared: PackProject | undefined,
  entries: ArchiveEntry[],
  ws: Workspace,
  slots: ReadonlyArray<{ project?: string; platform?: string }>,
): PackProject {
  const file = entries.find(({ path }) => path === `projects/${name}/project.json`);
  if (file?.type !== 'file') return refuse(`projects/${name}/project.json is not a regular file`);
  const config = JSON.parse(file.content.toString('utf-8')) as { repo_url?: string };
  const url = portableRepoUrl(name, config.repo_url ?? '', ws);
  const movesToManifest = url.startsWith('{{workspace}}') || declared?.repo_url !== undefined;
  if (config.repo_url !== undefined && (movesToManifest || url !== config.repo_url)) {
    if (movesToManifest) delete config.repo_url;
    else config.repo_url = url;
    file.content = Buffer.from(JSON.stringify(config, null, 2) + '\n');
  }
  const own = slots.filter((slot) => slot.project === name);
  const platform = declared?.platform ?? own.find((slot) => slot.platform)?.platform;
  if (!platform)
    return refuse(`project '${name}' has no slot and no pack to take its platform from`);
  return {
    dir: `projects/${name}`,
    platform,
    slots: Math.max(1, own.length || (declared?.slots ?? 1)),
    ...(declared?.short ? { short: declared.short } : {}),
    ...(movesToManifest && url ? { repo_url: url } : {}),
  };
}

function assertNoSecrets(entries: readonly ArchiveEntry[]): void {
  const hits = entries.flatMap((entry) => {
    const text =
      entry.type === 'file'
        ? entry.content.toString('utf-8')
        : entry.type === 'symlink'
          ? entry.target
          : '';
    const kinds = new Set(scanForFloorSecrets(text).map(({ kind }) => kind));
    return kinds.size > 0 ? [`${entry.path} (${[...kinds].join(', ')})`] : [];
  });
  if (hits.length > 0)
    refuse(`possible secret in ${hits.join('; ')}. Remove it, then export again`);
}

/** Read the finished archive back the way an import would. */
async function assertImportable(
  file: string,
  scratch: string,
  ws: Workspace,
  poolDir: string,
): Promise<void> {
  const { entries } = await readPackArchive(file);
  const dir = join(scratch, 'check');
  writePackEntries(entries, dir);
  const { pack, errors } = validatePackDir(dir, poolDir);
  if (!pack || errors.length > 0)
    return refuse(`an import would reject it:\n  - ${errors.join('\n  - ')}`);
  try {
    assertInstallable(readPackSnapshot(dir, pack, ws), pack.projects);
  } catch (error) {
    if (error instanceof PackOperationError) refuse(`an import would reject it: ${error.message}`);
    throw error;
  }
}

/** The pack a project came from, and its checkout while that still exists. */
function exportOrigin(
  project: string,
  ws: Workspace,
  state: WorkspaceState | null,
  wholePack = false,
): { packName?: string; installed?: PackState; packDir?: string } {
  const [packName, installed]: [string | undefined, PackState | undefined] = Object.entries(
    state?.packs ?? {},
  ).find(([, pack]) => pack.projects.includes(project)) ?? [undefined, undefined];
  if (wholePack && !packName)
    refuse(
      `project '${project}' was not installed from a pack, so there is no whole pack to export`,
    );
  const checkout = installed && resolvePackCheckoutDir(ws.root, installed.source);
  const packDir = checkout && existsSync(join(checkout, 'pack.json')) ? checkout : undefined;
  if (wholePack && !packDir) refuse(`the checkout of pack '${packName}' is missing: ${checkout}`);
  return { packName, installed, packDir };
}

function exportManifest(
  project: string,
  manifest: PackJson | undefined,
  projects: PackProject[],
  wholePack: boolean,
): PackJson {
  const keepsName = manifest && (wholePack || manifest.projects.length === 1);
  return {
    name: keepsName ? manifest.name : project,
    ...(manifest?.description ? { description: manifest.description } : {}),
    projects,
    ...(wholePack && manifest?.hooks ? { hooks: manifest.hooks } : {}),
    ...(manifest?.action_sheet ? { action_sheet: manifest.action_sheet } : {}),
  };
}

export async function exportProjectPack(
  project: string,
  ws: Workspace,
  options: ExportOptions = {},
): Promise<ExportResult> {
  const state = readState(ws);
  const { packName, installed, packDir } = exportOrigin(project, ws, state, options.wholePack);
  const manifest = packDir ? validManifest(packDir) : undefined;
  const base = packName ? readInstalledBase(ws, packName, installed) : undefined;
  const rulesDir = packDir ?? (packName && base ? installedPackDir(ws, packName) : undefined);
  if (packName && !rulesDir)
    refuse(
      `the checkout of pack '${packName}' is missing, so files it ignores cannot be told from pack content; restore it with: farmslot project update ${project}`,
    );
  const source: ExportSource = {
    ws,
    rulesDir,
    shipped: new Set(base?.tree.keys()),
    includeLearnings: options.includeLearnings ?? false,
  };
  const names = options.wholePack && installed ? installed.projects : [project];
  // Slot count and platform only: paths, ports, hosts, devices and vars stay here.
  const slots = state ? readPool(workspacePoolFile(ws, state)).slots : [];
  const notes: string[] = [];
  const entries: ArchiveEntry[] = [];
  const projects = names.map((name) => {
    const own = projectEntries(name, source);
    const declared = manifest?.projects.find((proj) => projectName(proj) === name);
    const exported = exportProject(name, declared, own, ws, slots);
    entries.push(...own);
    return exported;
  });
  if (rulesDir) entries.push(...packLevelEntries(rulesDir, options.wholePack ?? false));
  const single = !options.wholePack;
  if (single && manifest?.hooks)
    notes.push('the pack-level hooks are left out; an export of the whole pack keeps them');
  if (!options.includeLearnings) notes.push('learnings/ is left out unless you include it');
  const exported = exportManifest(project, manifest, projects, !single);
  entries.push({
    path: 'pack.json',
    type: 'file',
    content: Buffer.from(JSON.stringify(exported, null, 2) + '\n'),
    executable: false,
  });
  assertNoSecrets(entries);
  validateArchiveEntries(entries);
  const out = resolve(options.out ?? `${exported.name}.tar.gz`);
  const poolDir = state ? workspacePoolDir(ws, state) : join(ws.farmslotDir, 'pool');
  const sha256 = await writeChecked(entries, out, ws, poolDir);
  return {
    path: out,
    sha256,
    pack: exported.name,
    projects: names,
    files: entries.map(({ path }) => path).sort(),
    notes,
  };
}

function validManifest(packDir: string): PackJson | undefined {
  // Only the manifest matters here; the exported copy is validated as a whole at the end.
  const entry = listPackOwnedEntries(packDir).find(({ rel }) => rel === 'pack.json');
  return Buffer.isBuffer(entry?.content)
    ? (JSON.parse(entry.content.toString('utf-8')) as PackJson)
    : undefined;
}

/** Files outside `projects/`: all of them for a whole pack, else only the root ignore rules. */
function packLevelEntries(packDir: string, whole: boolean): ArchiveEntry[] {
  return listPackOwnedEntries(packDir)
    .filter(({ rel }) =>
      whole ? !/^(?:projects\/|pack\.json$|\.gitmodules$)/.test(rel) : rel === '.gitignore',
    )
    .map(({ rel, content }) => toEntry(packDir, rel, rel, content));
}

/** Write beside the destination, check it, then put it in place. */
async function writeChecked(
  entries: ArchiveEntry[],
  out: string,
  ws: Workspace,
  poolDir: string,
): Promise<string> {
  const format: ArchiveFormat | undefined = /\.zip$/i.test(out)
    ? 'zip'
    : /\.(?:tar\.gz|tgz)$/i.test(out)
      ? 'tar.gz'
      : undefined;
  if (!format) refuse(`--out must end in .tar.gz, .tgz or .zip: ${out}`);
  if (existsSync(out)) refuse(`${out} already exists`);
  const bytes = await writePackArchive(entries, format);
  const scratch = mkdtempSync(join(tmpdir(), 'pack-export-'));
  try {
    const draft = join(scratch, `pack.${format}`);
    writeFileSync(draft, bytes);
    await assertImportable(draft, scratch, ws, poolDir);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, bytes, { flag: 'wx', mode: 0o600 });
  return createHash('sha256').update(bytes).digest('hex');
}
