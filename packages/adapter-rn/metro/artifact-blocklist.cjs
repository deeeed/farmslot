'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** Root-level directories that recipe runs, farm packs and runners write to. */
const DEFAULT_RECIPE_ARTIFACT_DIRS = Object.freeze([
  '.task',
  'temp',
  '.farmslot',
  '.agent',
  '.runs',
  '.omx',
  'test-artifacts',
]);
const ARTIFACT_DIR_LIST_ENV = ['METRO_ADDITIONAL_ARTIFACT_DIRS', 'RECIPE_RN_METRO_IGNORE_DIRS'];
const ARTIFACT_PATH_ENV = ['FARMSLOT_RECIPE_ARTIFACTS_DIR', 'RECIPE_ARTIFACTS_DIR'];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unique(values) {
  return [...new Set(values)];
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}

/**
 * The path as given plus its symlink-free spelling. Metro may report either one
 * (macOS `/tmp` is `/private/tmp`). The leaf may not exist yet, so the nearest
 * existing ancestor is resolved.
 */
function pathSpellings(value) {
  const resolved = path.resolve(value);
  let existing = resolved;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    existing = path.dirname(existing);
  }
  return unique([
    resolved,
    path.join(fs.realpathSync(existing), path.relative(existing, resolved)),
  ]);
}

function isRepositoryRoot(directory) {
  if (
    fs.existsSync(path.join(directory, '.git')) ||
    fs.existsSync(path.join(directory, 'pnpm-workspace.yaml'))
  ) {
    return true;
  }
  const packageJsonPath = path.join(directory, 'package.json');
  return (
    fs.existsSync(packageJsonPath) &&
    Boolean(JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).workspaces)
  );
}

/** Nearest ancestor (or self) that is a git or workspace root; `projectRoot` when there is none. */
function findMonorepoRoot(projectRoot) {
  const start = path.resolve(projectRoot);
  for (let directory = start; ; directory = path.dirname(directory)) {
    if (isRepositoryRoot(directory)) return directory;
    if (path.dirname(directory) === directory) return start;
  }
}

function isInNodeModules(value) {
  return /(?:^|[/\\])node_modules(?:[/\\]|$)/i.test(value);
}

function checkoutRelativeDir(value, source) {
  const normalized = path.normalize(value).replace(/[/\\]+$/, '');
  if (
    path.isAbsolute(value) ||
    value.split(/[/\\]/).includes('..') ||
    isInNodeModules(value) ||
    normalized === '' ||
    normalized === '.'
  ) {
    throw new Error(
      `${source} accepts only non-root checkout-relative directories without ".." or "node_modules", received: ${JSON.stringify(value)}`,
    );
  }
  return normalized;
}

function artifactDirs(options, env) {
  const fromEnv = ARTIFACT_DIR_LIST_ENV.flatMap((name) =>
    (env[name] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => checkoutRelativeDir(value, name)),
  );
  const fromOptions = ['artifactDirs', 'extraDirs'].flatMap((name) =>
    (options[name] ?? []).map((value) => checkoutRelativeDir(value, name)),
  );
  return unique([...DEFAULT_RECIPE_ARTIFACT_DIRS, ...fromOptions, ...fromEnv]);
}

function watchedRoots(options) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const checkoutRoots = [projectRoot, options.monorepoRoot ?? findMonorepoRoot(projectRoot)];
  // Expo watches `<repo>/node_modules` itself, where `temp` is a package, not recipe output.
  const extraRoots = [...(options.watchFolders ?? []), ...(options.roots ?? [])].filter(
    (root) => !isInNodeModules(path.resolve(root)),
  );
  return unique([...checkoutRoots, ...extraRoots].flatMap(pathSpellings));
}

/**
 * Patterns for every artifact directory directly below a watched root. Each is
 * anchored to its root, so a dependency whose path merely contains `temp` is
 * never matched. One pattern per root keeps Metro's per-file test cheap.
 *
 * @param {{projectRoot?: string, monorepoRoot?: string, watchFolders?: readonly string[], roots?: readonly string[], artifactDirs?: readonly string[], extraDirs?: readonly string[], flags?: string}} [options]
 * @returns {RegExp[]}
 */
function createRecipeArtifactBlockList(options = {}) {
  const env = process.env;
  const roots = watchedRoots(options);
  const dirs = artifactDirs(options, env);
  const artifactPaths = ARTIFACT_PATH_ENV.flatMap((name) =>
    // Checked before symlinks resolve: a workspace package is linked from node_modules.
    env[name] && !isInNodeModules(path.resolve(env[name])) ? pathSpellings(env[name]) : [],
  );
  return roots.flatMap((root) => {
    const blocked = unique([
      ...dirs,
      ...artifactPaths
        .filter((candidate) => isInside(root, candidate))
        .map((candidate) => path.relative(root, candidate))
        .filter((dir) => !isInNodeModules(dir)),
    ]).filter((dir) => {
      // A checkout can itself live below a directory named `temp`; never block a watched root.
      const directory = path.join(root, dir);
      return !roots.some((other) => other === directory || isInside(directory, other));
    });
    if (blocked.length === 0) return [];
    const prefix = escapeRegExp(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
    return [
      new RegExp(
        `^${prefix}(?:${blocked.map(escapeRegExp).join('|')})(?:[/\\\\]|$)`,
        options.flags,
      ),
    ];
  });
}

/**
 * Wrap a resolved Expo or React Native Metro config so recipe output never
 * reaches Metro's file map (and so never triggers Fast Refresh).
 *
 * @template {object} T
 * @param {T} config
 * @param {Omit<NonNullable<Parameters<typeof createRecipeArtifactBlockList>[0]>, 'watchFolders' | 'flags'>} [options]
 * @returns {T}
 */
function withFarmslotMetroConfig(config, options = {}) {
  if (config === null || typeof config !== 'object' || typeof config.then === 'function') {
    throw new TypeError(
      'withFarmslotMetroConfig expects a resolved Metro config object; call or await the config first.',
    );
  }
  const current = config.resolver?.blockList;
  // Metro reuses one combined pattern, so `g` or `y` would make every other match fail.
  const existing = (Array.isArray(current) ? current : current ? [current] : []).map((pattern) =>
    pattern.global || pattern.sticky
      ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
      : pattern,
  );
  const patterns = createRecipeArtifactBlockList({
    ...options,
    projectRoot: options.projectRoot ?? config.projectRoot,
    watchFolders: config.watchFolders,
    // Metro refuses to combine patterns whose flags differ.
    flags: existing[0]?.flags ?? '',
  });
  const known = new Set(existing.map(String));
  return {
    ...config,
    resolver: {
      ...config.resolver,
      blockList: [...existing, ...patterns.filter((pattern) => !known.has(String(pattern)))],
    },
  };
}

module.exports = {
  DEFAULT_RECIPE_ARTIFACT_DIRS,
  createRecipeArtifactBlockList,
  findMonorepoRoot,
  withFarmslotMetroConfig,
};
