import path from 'node:path';

import { readChangelogWithFragments } from '../changelog-fragments.mjs';
import {
  applyChangelogCut,
  parseBullets,
  unreleasedMeaningfulBullets,
} from '../parse-changelog.mjs';

import {
  directCohortDepsOf,
  formatLockstepChangelogEntry,
  formatPublishCommands,
  resolveLockstepCohort,
} from './lockstep-cohort.mjs';
import { readJson } from './workspace-utils.mjs';

export const RELEASE_NOTES_TARGETS = {
  'apps/command-center/ui': 'apps/command-center/ui/src/generated/release-notes.json',
  'services/gateway': 'services/gateway/release-notes.json',
  'apps/companion': 'apps/companion/src/generated/release-notes.json',
};

export function assertPendingBulletsCovered(changelogContent, include, defer = []) {
  const pending = unreleasedMeaningfulBullets(changelogContent);
  const covered = new Set([...include, ...defer]);
  if (pending.some((bullet) => !covered.has(bullet))) {
    throw new Error(
      'Release proposal does not cover every Unreleased bullet (one merged after curation?); curate again',
    );
  }
}

export function appendWorkspaceCutWrites({
  root,
  dir,
  pkg,
  bump,
  nextVersion,
  date,
  content,
  fragments,
  include,
  defer,
  operatorSummary,
  lockstep,
  triggeredBy,
  writes,
  commitParts,
  plannedPackages,
  log,
}) {
  const changelogPath = path.join(root, dir, 'CHANGELOG.md');
  const nextChangelog = applyChangelogCut(content, {
    version: nextVersion,
    date,
    include,
    defer,
  });
  writes.push({ path: changelogPath, content: nextChangelog });
  for (const fragment of fragments) writes.push({ path: fragment, remove: true });
  const suffix = lockstep ? ` (lockstep ${bump})` : '';
  log(`[plan] ${dir}/CHANGELOG.md → ${nextVersion}${suffix}`);

  const pkgPath = path.join(root, dir, 'package.json');
  const pkgJson = readJson(pkgPath);
  pkgJson.version = nextVersion;
  writes.push({ path: pkgPath, content: `${JSON.stringify(pkgJson, null, 2)}\n` });
  log(`[plan] ${pkg.name} → ${nextVersion}${suffix}`);
  commitParts.push(`${path.basename(dir)}@${nextVersion}`);
  plannedPackages.push({
    dir,
    name: pkg.name,
    previousVersion: pkg.version,
    nextVersion,
    bump,
    lockstep,
    triggeredBy,
  });

  const notesTarget = RELEASE_NOTES_TARGETS[dir];
  if (notesTarget && operatorSummary?.length) {
    writes.push({
      path: path.join(root, notesTarget),
      content: `${JSON.stringify({ version: nextVersion, date, items: operatorSummary }, null, 2)}\n`,
    });
    log(`[plan] ${notesTarget}`);
  }
}

export function planNpmCohortCut({
  root,
  date,
  log,
  packages,
  proposal,
  selectedBumps,
  directEntries,
  idleEntries,
  alreadyCutDirs,
  resolveNextVersion,
  versionByDir,
  writes,
  commitParts,
  plannedPackages,
}) {
  const cohort = resolveLockstepCohort(packages, selectedBumps, {
    cohortSeeds: proposal.cohortSeeds ?? [],
  });
  for (const dir of Object.keys(proposal.workspaces)) {
    if (!cohort.bumpsByDir.has(dir) && !alreadyCutDirs.has(dir)) {
      log(`[skip] ${dir} — no bullets to release`);
    }
  }

  const cohortVersionByDir = new Map();
  for (const seedDir of cohort.seededDirs) {
    cohortVersionByDir.set(seedDir, packages.get(seedDir).version);
  }

  for (const dir of cohort.orderedDirs) {
    const pkg = packages.get(dir);
    const bump = cohort.bumpsByDir.get(dir);
    const isLockstep = cohort.propagatedDirs.has(dir);
    const direct = directEntries.get(dir);
    const nextVersion = resolveNextVersion(root, dir, pkg, bump);
    const triggeredDeps = directCohortDepsOf(pkg, packages, cohortVersionByDir);

    let content;
    let fragments;
    let include;
    let defer;
    let operatorSummary;

    if (direct && direct.include.length > 0) {
      ({ content, fragments, include, defer, operatorSummary } = direct);
    } else {
      const meta = direct ?? idleEntries.get(dir) ?? { defer: [], operatorSummary: [] };
      const loaded = direct
        ? { content: direct.content, fragments: direct.fragments }
        : readChangelogWithFragments(path.join(root, dir));
      content = loaded.content;
      fragments = loaded.fragments;
      defer = meta.defer;
      operatorSummary = meta.operatorSummary;
      assertPendingBulletsCovered(content, [], defer);

      const syntheticBullet =
        triggeredDeps.length > 0
          ? formatLockstepChangelogEntry(triggeredDeps)
          : `Cut ${pkg.name}@${nextVersion} release.`;

      if (isLockstep && new Set(parseBullets(content)).has(syntheticBullet)) {
        log(`[skip] ${dir} — lockstep alignment already cut`);
        cohortVersionByDir.set(dir, pkg.version);
        continue;
      }
      include = [syntheticBullet];
    }

    cohortVersionByDir.set(dir, nextVersion);
    versionByDir.set(dir, nextVersion);

    appendWorkspaceCutWrites({
      root,
      dir,
      pkg,
      bump,
      nextVersion,
      date,
      content,
      fragments,
      include,
      defer,
      operatorSummary,
      lockstep: isLockstep,
      triggeredBy: triggeredDeps.map((dep) => dep.name),
      writes,
      commitParts,
      plannedPackages,
      log,
    });
  }

  if (versionByDir.size === 0) return [];
  const activePublishDirs = cohort.publishOrder.filter(
    (dir) => versionByDir.has(dir) || cohort.seededDirs.has(dir),
  );
  return formatPublishCommands(packages, activePublishDirs);
}
