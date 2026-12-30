// Renders everything one fixture sync installs into a staging directory on the gateway host.
// The gateway pushes the staged files to a remote slot over its node link.
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readlink,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import type { ProjectVars, SlotVars } from './config.js';
import {
  assertSafeFixtureDestination,
  computeFixturePlan,
  type FixturePlanLog,
  renderFixtureDirectory,
} from './fixtures.js';
import { expandTemplate } from './hooks.js';

/**
 * Assemble the compose selection vars for a fixture plan. A project's `compose.var` may name ANY
 * exported variable (e.g. `TARGET`), not just FLOW_TYPE/APP/DOMAIN. The environment is seeded
 * first, then the explicit values overlay it; an absent one leaves the env value. Custom slots
 * default the FLOW_TYPE variant to `custom`.
 */
export function buildFixtureSelectionVars(opts: {
  env: NodeJS.ProcessEnv;
  flowType?: string;
  app?: string;
  domain?: string;
  slotMode?: string;
}): Record<string, string> {
  const selectionVars: Record<string, string> = {};
  for (const [key, value] of Object.entries(opts.env)) {
    if (typeof value === 'string') selectionVars[key] = value;
  }
  if (opts.flowType !== undefined) selectionVars.FLOW_TYPE = opts.flowType;
  if (opts.app !== undefined) selectionVars.APP = opts.app;
  if (opts.domain !== undefined) selectionVars.DOMAIN = opts.domain;
  if (!selectionVars.FLOW_TYPE && opts.slotMode === 'custom') {
    selectionVars.FLOW_TYPE = 'custom';
  }
  return selectionVars;
}

/** One pattern of a directory fixture's `exclude`, with rsync's `--exclude` meaning. */
function excludeMatcher(pattern: string): (relPath: string, directory: boolean) => boolean {
  const directoryOnly = pattern.endsWith('/');
  const body = directoryOnly ? pattern.slice(0, -1) : pattern;
  const anchored = body.startsWith('/');
  const glob = anchored ? body.slice(1) : body;
  const source = glob.replace(/\*\*|\*|\?|\[[^\]]+\]|[\\^$.|+(){}[\]]/gu, (token) => {
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    if (token.length > 1) return token.replace(/^\[!/u, '[^');
    return `\\${token}`;
  });
  const expression = new RegExp(`${anchored ? '^' : '(?:^|/)'}${source}$`, 'u');
  return (relPath, directory) => (directory || !directoryOnly) && expression.test(relPath);
}

/**
 * Copies a directory fixture as `rsync -a` does: modes and symlinks kept, excluded paths left out.
 * Returns the source mode of every staged directory.
 */
async function copyFixtureDirectory(
  source: string,
  target: string,
  exclude: readonly string[],
): Promise<Map<string, number>> {
  const modes = new Map<string, number>();
  const matchers = exclude.map(excludeMatcher);
  const walk = async (relDir: string): Promise<void> => {
    await mkdir(path.join(target, relDir), { recursive: true });
    for (const entry of await readdir(path.join(source, relDir), { withFileTypes: true })) {
      const relPath = path.posix.join(relDir, entry.name);
      if (matchers.some((matches) => matches(relPath, entry.isDirectory()))) continue;
      const from = path.join(source, relPath);
      const to = path.join(target, relPath);
      if (entry.isDirectory()) await walk(relPath);
      else if (entry.isSymbolicLink()) await symlink(await readlink(from), to);
      else if (entry.isFile()) {
        await copyFile(from, to);
        const { mode, atime, mtime } = await stat(from);
        await chmod(to, mode & 0o777);
        await utimes(to, atime, mtime);
      }
    }
    // Its owner must still be able to render, list and remove what is staged here.
    const { mode } = await stat(path.join(source, relDir));
    modes.set(path.join(target, relDir), mode & 0o777);
    await chmod(path.join(target, relDir), (mode & 0o777) | 0o700);
  };
  await walk('');
  return modes;
}

export interface StagedFixture {
  /** Destination relative to the slot checkout. */
  dst: string;
  /** The staged file, symlink or directory. */
  staged: string;
  /**
   * `template` files are laid over the checkout one by one and win over `directory` entries,
   * which are copies of a whole pack directory.
   */
  kind: 'template' | 'directory';
  /** The mode to install a directory with; its staged copy stays open to its owner. */
  mode?: number;
}

export interface StagedFixtures {
  /** In install order: every directory entry comes before the first template. */
  entries: StagedFixture[];
  logs: FixturePlanLog[];
  /** Destinations of the directory fixtures, for the operator log. */
  directories: string[];
}

export interface StageFixturesOptions {
  slotVars: SlotVars;
  projectVars: ProjectVars;
  selectionVars: Record<string, string>;
  domain?: string;
  /** The slot's node-support bundle; `{{farmslot_dir}}` stands in for it when absent. */
  nodeSupportDir?: string;
  /** An existing empty directory. */
  stage: string;
}

/** Everything is read and rendered here, so a broken pack fails before the checkout changes. */
export async function stageFixtures(options: StageFixturesOptions): Promise<StagedFixtures> {
  const { slotVars, projectVars, selectionVars, domain, nodeSupportDir, stage } = options;
  const extraVars = {
    ...(domain ? { domain } : {}),
    ...(nodeSupportDir ? { node_support_dir: nodeSupportDir } : {}),
  };
  const plan = await computeFixturePlan({ slotVars, projectVars, selectionVars, extraVars });
  const farmslotDir = expandTemplate('{{farmslot_dir}}', slotVars, projectVars);
  const entries: StagedFixture[] = [];
  const directories: string[] = [];
  const list = async (
    staged: string,
    dst: string,
    modes: ReadonlyMap<string, number>,
  ): Promise<void> => {
    for (const entry of await readdir(staged, { withFileTypes: true })) {
      const child = {
        staged: path.join(staged, entry.name),
        dst: path.posix.join(dst, entry.name),
      };
      assertSafeFixtureDestination(child.dst);
      entries.push({ ...child, kind: 'directory', mode: modes.get(child.staged) });
      if (entry.isDirectory()) await list(child.staged, child.dst, modes);
    }
  };
  for (const [index, entry] of (projectVars.projectJson.fixtures?.directories ?? []).entries()) {
    const dst = path.posix.normalize(expandTemplate(entry.dst, slotVars, projectVars, extraVars));
    const staged = path.join(stage, `directory-${index}`);
    const source = path.join(projectVars.projectFixturesDir, entry.src);
    const modes = await copyFixtureDirectory(source, staged, entry.exclude ?? []);
    await renderFixtureDirectory(staged, slotVars, projectVars, {
      ...extraVars,
      farmslot_dir: farmslotDir,
      node_support_dir: nodeSupportDir ?? farmslotDir,
    });
    entries.push({ dst, staged, kind: 'directory', mode: modes.get(staged) });
    await list(staged, dst, modes);
    directories.push(dst);
  }
  for (const [index, { dst, content, mode }] of plan.files.entries()) {
    const staged = path.join(stage, `template-${index}`);
    await writeFile(staged, content, mode === undefined ? undefined : { mode });
    if (mode !== undefined) await chmod(staged, mode);
    entries.push({ dst, staged, kind: 'template' });
  }
  return { entries, logs: plan.logs, directories };
}
