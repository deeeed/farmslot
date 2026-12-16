import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { expandPackVars, type PackProject } from './pack.js';
import type { Workspace } from './workspace.js';

type ProjectDefaults = Record<string, unknown>;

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

/**
 * Per-flow `defaults` (worker runner/model) a pack sync must keep: the installed entry wins for
 * each flow it names, and flows only the pack names are added. Undefined when the result is
 * exactly the pack's own defaults, so an untouched project.json installs byte-for-byte.
 */
export function keptProjectDefaults(
  installedPath: string,
  packPath: string,
): ProjectDefaults | undefined {
  const installed = readDefaults(installedPath);
  if (!installed) return undefined;
  const pack = readDefaults(packPath) ?? {};
  const merged = { ...pack, ...installed };
  return isDeepStrictEqual(merged, pack) ? undefined : merged;
}

/** The project.json a pack sync installs: the pack's copy, plus the pack repo_url and kept defaults. */
export function installedProjectJson(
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

/** Write the installed project.json, leaving a pack copy that already holds these bytes alone. */
export function writeInstalledProjectJson(target: string, content: Buffer): void {
  if (!readFileSync(target).equals(content)) writeFileSync(target, content);
}
