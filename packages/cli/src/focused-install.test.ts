import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../..', import.meta.url));

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
}

/** Workspace manifests by package name, from the workspace globs the CLI snapshot installs. */
function workspaceManifests(): Map<string, Manifest> {
  const manifests = new Map<string, Manifest>();
  for (const group of ['packages', 'services']) {
    for (const entry of readdirSync(path.join(repo, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let text: string;
      try {
        text = readFileSync(path.join(repo, group, entry.name, 'package.json'), 'utf8');
      } catch (error) {
        // A directory without a manifest is not a workspace.
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
        throw error;
      }
      const manifest = JSON.parse(text) as Manifest;
      if (manifest.name) manifests.set(manifest.name, manifest);
    }
  }
  return manifests;
}

/** What `yarn workspaces focus @farmslot/cli` installs: the declared workspace dependency closure. */
function focusedWorkspaces(root: string, manifests: Map<string, Manifest>): Set<string> {
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const [dependency, range] of Object.entries(manifests.get(name)?.dependencies ?? {}))
      if (range.startsWith('workspace:') && manifests.has(dependency)) visit(dependency);
  };
  visit(root);
  return seen;
}

test('a focused @farmslot/cli install includes @farmslot/skills, which agent-runtime resolves at runtime', () => {
  const focused = focusedWorkspaces('@farmslot/cli', workspaceManifests());
  // agent-runtime resolves @farmslot/skills without declaring it (that would be a cycle), so
  // every focused install that ships agent-runtime must bring @farmslot/skills itself.
  assert.ok(focused.has('@farmslot/agent-runtime'));
  assert.ok(focused.has('@farmslot/skills'), [...focused].sort().join(', '));
});
