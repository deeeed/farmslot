const BUMP_RANK = {
  patch: 1,
  minor: 2,
  major: 3,
};

const RUNTIME_DEP_SECTIONS = ['dependencies', 'peerDependencies', 'optionalDependencies'];

export function maxBump(left, right) {
  if (!left) return right;
  if (!right) return left;
  if (!BUMP_RANK[left]) throw new Error(`Unknown bump '${left}'`);
  if (!BUMP_RANK[right]) throw new Error(`Unknown bump '${right}'`);
  return BUMP_RANK[left] >= BUMP_RANK[right] ? left : right;
}

export function isPublishablePackage(pkg) {
  return Boolean(pkg && typeof pkg.name === 'string' && pkg.private !== true);
}

/**
 * Returns sorted package names referenced via a `workspace:` range in
 * `dependencies`, `peerDependencies`, or `optionalDependencies`.
 * `devDependencies` are intentionally excluded because Yarn Berry only rewrites
 * runtime/consumer dependency sections at `yarn npm publish` time.
 */
export function workspaceDependenciesOf(pkg) {
  const deps = new Set();
  for (const section of RUNTIME_DEP_SECTIONS) {
    const entries = pkg?.[section];
    if (!entries || typeof entries !== 'object') continue;
    for (const [depName, range] of Object.entries(entries)) {
      if (typeof range === 'string' && range.startsWith('workspace:')) {
        deps.add(depName);
      }
    }
  }
  return [...deps].sort();
}

/** Runtime assets still propagate lockstep bumps but do not impose a build or publish order. */
export function orderingDependenciesOf(pkg, dependencies = workspaceDependenciesOf(pkg)) {
  return dependencies.filter((name) => !pkg.farmslot?.runtimeOnlyDependencies?.includes(name));
}

/**
 * Orders `targetDirs` by build dependencies, excluding runtime-only assets.
 * Traverse the full graph to preserve transitive order even on subsets.
 */
export function sortWorkspacesTopologically(packages, targetDirs) {
  const targetSet = new Set(targetDirs);
  const byName = new Map();
  const entries = [];
  for (const [dir, pkg] of packages.entries()) {
    if (!pkg || typeof pkg.name !== 'string') continue;
    const entry = { dir, name: pkg.name, deps: orderingDependenciesOf(pkg) };
    byName.set(pkg.name, entry);
    entries.push(entry);
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));

  const ordered = [];
  const state = new Map();
  const visit = (entry) => {
    const seen = state.get(entry.name);
    if (seen === 'done') return;
    if (seen === 'visiting') throw new Error(`dependency cycle through ${entry.name}`);
    state.set(entry.name, 'visiting');
    for (const depName of entry.deps) {
      const target = byName.get(depName);
      if (target) visit(target);
    }
    state.set(entry.name, 'done');
    if (targetSet.has(entry.dir)) ordered.push(entry.dir);
  };

  for (const entry of entries) {
    if (targetSet.has(entry.dir)) visit(entry);
  }
  return ordered;
}

/**
 * Computes the transitive lockstep closure for publishable (`!pkg.private`)
 * workspace packages whose `dependencies`, `peerDependencies`, or
 * `optionalDependencies` reference any bumped (or seeded) publishable package
 * via a `workspace:` range.
 *
 * - Selected packages retain their explicit bump (`patch`, `minor`, or `major`).
 * - Transitive dependents are added with at least a `patch` bump; explicit
 *   higher bumps on already-selected dependents are never downgraded.
 * - Private packages (`pkg.private === true`) are never included.
 * - Optional `cohortSeeds` propagate to transitive dependents without bumping
 *   the seed itself again (e.g. `packages/protocol` already cut in `hosted-cc`),
 *   while still placing the seed ahead of its dependents in `publishOrder`.
 */
export function resolveLockstepCohort(packages, selectedBumpsInput, options = {}) {
  const defaultLockstepBump = options.defaultLockstepBump ?? 'patch';
  if (!BUMP_RANK[defaultLockstepBump]) {
    throw new Error(`Unknown bump '${defaultLockstepBump}'`);
  }

  const selectedEntries =
    selectedBumpsInput instanceof Map
      ? [...selectedBumpsInput.entries()]
      : Object.entries(selectedBumpsInput ?? {});

  const publishable = new Map();
  const byName = new Map();
  for (const [dir, pkg] of packages.entries()) {
    if (!isPublishablePackage(pkg)) continue;
    publishable.set(dir, pkg);
    byName.set(pkg.name, { dir, pkg });
  }

  const dependentsByDir = new Map();
  for (const [dir, pkg] of publishable.entries()) {
    for (const depName of workspaceDependenciesOf(pkg)) {
      const target = byName.get(depName);
      if (!target || target.dir === dir) continue;
      let list = dependentsByDir.get(target.dir);
      if (!list) {
        list = new Set();
        dependentsByDir.set(target.dir, list);
      }
      list.add(dir);
    }
  }

  const bumpsByDir = new Map();
  const propagatedDirs = new Set();
  const seededDirs = new Set();
  const triggeredBy = new Map();
  const visited = new Set();
  const queue = [];

  for (const [dir, bump] of selectedEntries) {
    if (!publishable.has(dir)) continue;
    if (!BUMP_RANK[bump]) throw new Error(`Unknown bump '${bump}'`);
    bumpsByDir.set(dir, maxBump(bumpsByDir.get(dir), bump));
    if (!visited.has(dir)) {
      visited.add(dir);
      queue.push(dir);
    }
  }

  for (const seedDir of options.cohortSeeds ?? []) {
    if (!publishable.has(seedDir)) continue;
    if (!bumpsByDir.has(seedDir)) seededDirs.add(seedDir);
    if (!visited.has(seedDir)) {
      visited.add(seedDir);
      queue.push(seedDir);
    }
  }

  while (queue.length > 0) {
    const depDir = queue.shift();
    const dependents = [...(dependentsByDir.get(depDir) ?? [])].sort();
    for (const dependentDir of dependents) {
      let sources = triggeredBy.get(dependentDir);
      if (!sources) {
        sources = new Set();
        triggeredBy.set(dependentDir, sources);
      }
      sources.add(depDir);

      const existingBump = bumpsByDir.get(dependentDir);
      if (!existingBump) {
        bumpsByDir.set(dependentDir, defaultLockstepBump);
        propagatedDirs.add(dependentDir);
      } else {
        bumpsByDir.set(dependentDir, maxBump(existingBump, defaultLockstepBump));
      }

      if (!visited.has(dependentDir)) {
        visited.add(dependentDir);
        queue.push(dependentDir);
      }
    }
  }

  const orderedDirs = sortWorkspacesTopologically(publishable, [...bumpsByDir.keys()]);
  const publishTargets = new Set([...bumpsByDir.keys(), ...seededDirs]);
  const publishOrder = sortWorkspacesTopologically(publishable, [...publishTargets]);

  return {
    orderedDirs,
    publishOrder,
    bumpsByDir,
    propagatedDirs,
    seededDirs,
    triggeredBy,
  };
}

/**
 * Returns the direct `workspace:` dependencies of `pkg` that belong to the
 * current release cohort, sorted by package name.
 */
export function directCohortDepsOf(pkg, packages, cohortVersionByDir) {
  const byName = new Map();
  for (const [dir, candidate] of packages.entries()) {
    if (isPublishablePackage(candidate)) byName.set(candidate.name, { dir, pkg: candidate });
  }
  const deps = [];
  for (const depName of workspaceDependenciesOf(pkg)) {
    const target = byName.get(depName);
    if (!target) continue;
    const version = cohortVersionByDir.get(target.dir);
    if (!version) continue;
    deps.push({ dir: target.dir, name: target.pkg.name, version });
  }
  deps.sort((left, right) => left.name.localeCompare(right.name));
  return deps;
}

export function formatLockstepChangelogEntry(deps) {
  if (!deps.length) {
    return 'Align workspace dependency ranges with the release cohort.';
  }
  const labels = deps.map((dep) => `${dep.name}@${dep.version}`);
  return `Align workspace dependency ranges with the ${labels.join(', ')} release cohort.`;
}

export function formatPublishCommands(packages, publishOrder) {
  return publishOrder
    .map((dir) => packages.get(dir))
    .filter((pkg) => isPublishablePackage(pkg))
    .map((pkg) => `yarn workspace ${pkg.name} npm publish`);
}
