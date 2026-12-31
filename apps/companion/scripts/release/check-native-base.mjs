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
const NATIVE_PATHS = [
  'app.config.ts',
  'app.config.js',
  'app.config.json',
  'app.json',
  'eas.json',
  'react-native.config.js',
  'android',
  'deps',
  'ios',
  'modules',
  'plugins',
  'scripts/eas-build-pre-install.sh',
  'scripts/install-ghostty-prebuilts.mjs',
  'scripts/install-sherpa-prebuilts.mjs',
].map((name) => `${APP}/${name}`);
// The devDependencies that never reach the app. Expo links native modules found in the others.
const TOOLS =
  /^(@babel\/core|@farmslot\/recipe-runner|@types\/.+|agent-device|dotenv-flow|joi|tsx|typescript)$/;
// A run that also builds may start a version, so the tag may not exist yet.
const newBuild = process.argv.includes('--new-build');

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
  for (const block of text.replace(/[ \t\r]+$/gm, '').split('\n\n')) {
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

/**
 * Every package Companion's runtime dependencies resolve to, directly or through others.
 * A JavaScript-only package counts too, because yarn.lock does not say which packages are native.
 */
function resolvedPackages(read) {
  const { byDescriptor, byName } = parseLockfile(read('yarn.lock'));
  const manifest = JSON.parse(read(`${APP}/package.json`));
  const app = byDescriptor.get(`${manifest.name}@workspace:${APP}`);
  if (!app) refuse(`yarn.lock has no entry for ${manifest.name}.`);
  const find = (name, range) => {
    const exact = byDescriptor.get(`${name}@${range}`);
    // A root "resolutions" entry replaces the range, so match by name instead.
    const entries = exact ? [exact] : byName.get(name);
    if (!entries) refuse(`yarn.lock does not resolve ${name}@${range}. Run yarn install.`);
    return entries;
  };

  const resolved = new Set();
  const queue = [];
  const linked = Object.entries(manifest.devDependencies).filter(([name]) => !TOOLS.test(name));
  const direct = { ...Object.fromEntries(linked), ...manifest.dependencies };
  for (const [name, range] of Object.entries(direct)) {
    const locked = app.dependencies.get(name);
    if (locked !== range && locked !== `npm:${range}`) {
      refuse(`yarn.lock has ${name}@${locked}, package.json has ${range}. Run yarn install.`);
    }
    queue.push([name, locked]);
    // Which version the app itself uses matters when another package keeps the old one.
    for (const entry of find(name, locked)) resolved.add(`${name}@direct:${entry.resolution}`);
  }
  while (queue.length > 0) {
    for (const entry of find(...queue.pop())) {
      if (resolved.has(entry.resolution)) continue;
      resolved.add(entry.resolution);
      const workspace = /@workspace:(.+)$/.exec(entry.resolution)?.[1];
      if (!workspace) {
        queue.push(...entry.dependencies);
        continue;
      }
      // yarn.lock mixes a workspace's devDependencies in, and those never reach the app.
      const pkg = JSON.parse(read(`${workspace}/package.json`));
      for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
        queue.push([name, entry.dependencies.get(name)]);
      }
    }
  }
  return resolved;
}

const inCheckout = (file) => readFileSync(path.join(repoRoot, file), 'utf8');
const manifest = JSON.parse(inCheckout(`${APP}/package.json`));
const tag = `companion-v${manifest.version}`;
const tagRef = `refs/tags/${tag}`;
if (git('tag', '--list', tag).trim() !== tag) {
  if (newBuild) {
    if (git('ls-remote', '--tags', 'origin', tagRef).trim()) {
      refuse(`${tag} exists on origin but not here. Run git fetch --tags.`);
    }
    console.log(`[release] No ${tag} tag, so this build starts ${manifest.version}.`);
    process.exit(0);
  }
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

const before = resolvedPackages(atTag);
const after = resolvedPackages(inCheckout);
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
