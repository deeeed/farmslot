import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { expandPackVars, type PackProject } from './pack.js';
import type { Workspace } from './workspace.js';

type ProjectDefaults = Record<string, unknown>;

/** A file a pack sync keeps in its recovery stage until the new copy is complete. */
export interface StagedFile {
  rel: string;
  content: Buffer;
  mode: number;
}

function readDefaults(projectJsonPath: string): ProjectDefaults | undefined {
  if (!existsSync(projectJsonPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(projectJsonPath, 'utf-8'));
  } catch (error) {
    // An unparseable installed copy has no defaults to keep: the pack replace backs it up.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const defaults = (parsed as { defaults?: unknown } | null)?.defaults;
  return defaults && typeof defaults === 'object' && !Array.isArray(defaults)
    ? (defaults as ProjectDefaults)
    : undefined;
}

/** The project.json a pack sync installs: the pack's copy, plus the pack repo_url and kept defaults. */
function installedProjectJson(
  proj: PackProject,
  src: string,
  ws: Workspace,
  defaults?: ProjectDefaults,
): Buffer {
  const content = readFileSync(join(src, 'project.json'));
  if (!proj.repo_url && !defaults) return content;
  const projectJson = JSON.parse(content.toString('utf-8')) as { repo_url?: string };
  if (proj.repo_url) projectJson.repo_url = expandPackVars(proj.repo_url, { workspace: ws.root });
  if (defaults) Object.assign(projectJson, { defaults });
  return Buffer.from(JSON.stringify(projectJson, null, 2) + '\n');
}

/**
 * The project.json bytes a pack sync installs over `dest`. Per-flow `defaults` (worker
 * runner/model) in the installed copy win over the pack's, and flows only the pack names are
 * added. When that keeps an entry the pack does not ship, the flows are reported and the merged
 * copy joins the recovery stage, so a sync interrupted after the delete still keeps them. An
 * untouched project.json installs as the pack's bytes.
 */
export function planProjectJson(
  proj: PackProject,
  src: string,
  dest: string,
  ws: Workspace,
  info: (message: string) => void,
): { content: Buffer; stage: StagedFile[] } {
  const packPath = join(src, 'project.json');
  const installed = readDefaults(join(dest, 'project.json')) ?? {};
  const pack = readDefaults(packPath) ?? {};
  const overrides = Object.keys(installed).filter(
    (flow) => !isDeepStrictEqual(installed[flow], pack[flow]),
  );
  if (overrides.length === 0) return { content: installedProjectJson(proj, src, ws), stage: [] };
  const content = installedProjectJson(proj, src, ws, { ...pack, ...installed });
  info(
    `kept operator defaults for ${overrides.join(', ')} in projects/${basename(dest)}/project.json: the pack ships different or no defaults`,
  );
  return { content, stage: [{ rel: 'project.json', content, mode: statSync(packPath).mode }] };
}
