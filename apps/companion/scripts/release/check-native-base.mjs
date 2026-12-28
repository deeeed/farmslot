// Refuses an over-the-air update that installed apps may not be able to run.
// Installed apps accept every update for their runtimeVersion, which is the package.json version
// (see app.config.ts). The companion-v<version> tag marks the commit their native build came from,
// so the checkout being published must have the same native inputs as that tag.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const APP = 'apps/companion';
const NATIVE_PATHS = ['app.config.ts', 'app.json', 'eas.json', 'deps', 'modules', 'plugins'].map(
  (name) => `${APP}/${name}`,
);

function refuse(message) {
  console.error(`ERROR: refusing this update. ${message}`);
  process.exit(1);
}

function git(...args) {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    refuse(`git ${args.join(' ')} failed: ${result.stderr || result.error}`);
  }
  return result.stdout;
}

const packageName = (descriptor) => /^(@?[^@]+)@/.exec(descriptor)[1];

function parseLockfile(text) {
  const byDescriptor = new Map();
  const byName = new Map();
  for (const block of text.split('\n\n')) {
    const resolution = /^ {2}resolution: "(.+)"$/m.exec(block)?.[1];
    if (!resolution) continue;
    const dependencies = /^ {2}dependencies:\n((?: {4}.+\n?)+)/m.exec(block)?.[1] ?? '';
    const entry = {
      resolution,
      dependencies: new Map(
        [...dependencies.matchAll(/^ {4}"?([^":]+)"?: "?(.+?)"?$/gm)].map((m) => [m[1], m[2]]),
      ),
    };
    const descriptors = /^"?(.+?)"?:\n/.exec(block)[1].split(', ');
    for (const descriptor of descriptors) {
      byDescriptor.set(descriptor.replace(/::locator=.*$/, ''), entry);
    }
    const name = packageName(resolution);
    byName.set(name, [...(byName.get(name) ?? []), entry]);
  }
  return { byDescriptor, byName };
}

/** Every package Companion's runtime dependencies resolve to, directly or through others. */
function resolvedPackages(lockfile, manifest) {
  const { byDescriptor, byName } = parseLockfile(lockfile);
  const app = byDescriptor.get(`${manifest.name}@workspace:${APP}`);
  if (!app) refuse(`yarn.lock has no entry for ${manifest.name}.`);
  const resolved = new Set();
  const queue = Object.keys(manifest.dependencies).map((name) => [
    name,
    app.dependencies.get(name),
  ]);
  while (queue.length > 0) {
    const [name, range] = queue.pop();
    const exact = byDescriptor.get(`${name}@${range}`);
    // A root "resolutions" entry replaces the range, so match by name instead.
    const entries = exact ? [exact] : byName.get(name);
    if (!entries) refuse(`yarn.lock does not resolve ${name}@${range}. Run yarn install.`);
    for (const entry of entries) {
      if (resolved.has(entry.resolution)) continue;
      resolved.add(entry.resolution);
      queue.push(...entry.dependencies);
    }
  }
  return resolved;
}

const manifest = JSON.parse(readFileSync(path.join(repoRoot, APP, 'package.json'), 'utf8'));
const tag = `companion-v${manifest.version}`;
const tagRef = `refs/tags/${tag}`;
if (spawnSync('git', ['rev-parse', '-q', '--verify', tagRef], { cwd: repoRoot }).status !== 0) {
  refuse(
    `There is no ${tag} tag, so no native build is known to run ${manifest.version} updates. ` +
      'Ship and tag the native build first. If it already shipped, run git fetch --tags.',
  );
}
const atTag = (file) => git('show', `${tagRef}:${file}`);
const baseManifest = JSON.parse(atTag(`${APP}/package.json`));
if (baseManifest.version !== manifest.version) {
  refuse(`${tag} points at Companion ${baseManifest.version}.`);
}

const before = resolvedPackages(atTag('yarn.lock'), baseManifest);
const after = resolvedPackages(readFileSync(path.join(repoRoot, 'yarn.lock'), 'utf8'), manifest);
const patches = [...before, ...after].flatMap(
  (r) => r.match(/\.yarn\/patches\/[^:#&]+\.patch/g) ?? [],
);
const paths = [...NATIVE_PATHS, ...new Set(patches)];
const changed = [
  // Compared with the working tree, because that is what EAS Update bundles.
  ...git('diff', '--name-only', '--no-renames', tagRef, '--', ...paths).split('\n'),
  ...git('ls-files', '--others', '--exclude-standard', '--', ...paths).split('\n'),
  ...new Set(
    [...after]
      .filter((r) => !before.has(r))
      .concat([...before].filter((r) => !after.has(r)))
      .map(packageName),
  ),
].filter(Boolean);
// Build options that native packages read from package.json.
for (const [label, read] of [
  ['enriched-markdown', (pkg) => pkg['enriched-markdown']],
  ['expo.autolinking', (pkg) => pkg.expo?.autolinking],
]) {
  if (JSON.stringify(read(manifest)) !== JSON.stringify(read(baseManifest))) {
    changed.push(`${APP}/package.json ${label}`);
  }
}

if (changed.length > 0) {
  const shown = changed.slice(0, 20).map((item) => `  ${item}`);
  if (changed.length > shown.length) shown.push(`  and ${changed.length - shown.length} more`);
  refuse(
    `Native inputs changed since ${tag}:\n${shown.join('\n')}\n` +
      'Bump the Companion version and ship a native build instead.',
  );
}
console.log(`[release] Native inputs match ${tag}.`);
