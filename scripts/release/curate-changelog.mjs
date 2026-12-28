#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RELEASE_NOTES_TARGETS } from './lib/cut-planner.mjs';
import { resolveLockstepCohort } from './lib/lockstep-cohort.mjs';
import { preBumpedCutVersion } from './lib/pre-bumped.mjs';
import { loadWorkspacePackages, readJson } from './lib/workspace-utils.mjs';
import { readChangelogWithFragments } from './changelog-fragments.mjs';
import { parseChangelog } from './parse-changelog.mjs';
import { publishableWorkspaces, resolveReleaseGroup } from './release-groups.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Maintenance must be explicitly labeled. Operator features such as "Hide tests"
// and CI progress contain these words too, so matching anywhere loses features.
const MAINTENANCE_PREFIX = /^(?:chore|ci|tests?|docs?|style)(?:\([^)]+\))?:\s/i;

function isOperatorFacing(bullet) {
  return !MAINTENANCE_PREFIX.test(bullet);
}

function rewriteForOperator(bullet) {
  // One line per summary item: wrapped text joins, nested points drop.
  const lines = [];
  for (const line of bullet.split('\n')) {
    if (lines.length > 0 && /^\s*- /.test(line)) break;
    lines.push(line.trim());
  }
  return lines
    .join(' ')
    .replace(/^Add\s+/i, '')
    .replace(/^Show\s+/i, 'View ')
    .replace(/\.$/, '')
    .trim();
}

export function buildWorkspaceProposal(dir, bullets) {
  const include = [...bullets];
  const operatorSummary = bullets.filter(isOperatorFacing).map(rewriteForOperator).slice(0, 5);
  return {
    include,
    defer: [],
    operatorSummary,
  };
}

function dedupeSummaries(workspaces) {
  const seen = new Set();
  for (const entry of Object.values(workspaces)) {
    entry.operatorSummary = entry.operatorSummary.filter((line) => {
      const key = line.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
}

export function buildProposal({ groupId, bump = 'patch', repoRoot: customRoot, cohortSeeds = [] }) {
  const root = customRoot ?? repoRoot;
  const group = resolveReleaseGroup(groupId);
  const packages = loadWorkspacePackages(root);
  const groupWorkspaces =
    groupId === 'npm' && customRoot
      ? publishableWorkspaces(path.join(root, 'packages'))
      : group.workspaces;
  const workspaces = {};

  for (const dir of groupWorkspaces) {
    const pkg = packages.get(dir);
    if (!pkg) throw new Error(`Workspace not found: ${dir}`);
    const changelogPath = path.join(root, dir, 'CHANGELOG.md');
    const { content } = readChangelogWithFragments(path.join(root, dir));
    const parsed = parseChangelog(changelogPath, content);
    workspaces[dir] = buildWorkspaceProposal(dir, parsed.unreleased);
    const preBumped = preBumpedCutVersion(root, dir, pkg.version, content, bump);
    if (preBumped) {
      // Notes already written for this version stay, instead of the first few changelog bullets.
      const notes = readJson(path.join(root, RELEASE_NOTES_TARGETS[dir]));
      if (notes.version === preBumped) workspaces[dir].operatorSummary = notes.items;
    }
  }

  dedupeSummaries(workspaces);

  if (groupId === 'npm') {
    const selectedBumps = new Map();
    for (const [dir, entry] of Object.entries(workspaces)) {
      if (entry.include.length > 0) selectedBumps.set(dir, bump);
    }
    const cohort = resolveLockstepCohort(packages, selectedBumps, { cohortSeeds });
    for (const dir of cohort.propagatedDirs) {
      if (!workspaces[dir]) continue;
      const dependsOn = [...(cohort.triggeredBy.get(dir) ?? [])]
        .map((depDir) => packages.get(depDir)?.name)
        .filter(Boolean)
        .sort();
      workspaces[dir].lockstep = {
        bump: cohort.bumpsByDir.get(dir),
        dependsOn,
      };
    }
  }

  return {
    group: groupId,
    bump,
    ...(cohortSeeds.length > 0 ? { cohortSeeds: [...cohortSeeds] } : {}),
    createdAt: new Date().toISOString(),
    workspaces,
  };
}

function printProposalSummary(proposal) {
  console.log(`Release proposal for group '${proposal.group}' (${proposal.bump}):`);
  for (const [dir, entry] of Object.entries(proposal.workspaces)) {
    console.log(`\n${dir}`);
    console.log(`  include (${entry.include.length}):`);
    for (const line of entry.include) console.log(`    - ${line}`);
    console.log(`  defer (${entry.defer.length}):`);
    for (const line of entry.defer) console.log(`    - ${line}`);
    if (entry.lockstep) {
      console.log(
        `  lockstep (${entry.lockstep.bump}): depends on ${entry.lockstep.dependsOn.join(', ')}`,
      );
    }
    console.log(`  operatorSummary:`);
    for (const line of entry.operatorSummary) console.log(`    * ${line}`);
  }
}

export function optionValue(args, name) {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

export function parseCurateArgs(args) {
  const group = optionValue(args, '--group');
  const bump = optionValue(args, '--bump') ?? 'patch';
  const out = optionValue(args, '--out') ?? '.release-cut/proposal.json';
  if (!['patch', 'minor', 'major'].includes(bump)) {
    throw new Error(`Invalid --bump '${bump}' (expected patch, minor, or major)`);
  }
  return { group, bump, out };
}

function main() {
  const { group: groupArg, bump: bumpArg, out: outArg } = parseCurateArgs(process.argv.slice(2));

  if (!groupArg) {
    console.error(
      'Usage: node scripts/release/curate-changelog.mjs --group <id> [--bump patch|minor|major] [--out path]',
    );
    process.exit(1);
  }

  const proposal = buildProposal({ groupId: groupArg, bump: bumpArg });
  const outPath = path.resolve(repoRoot, outArg);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(proposal, null, 2)}\n`, 'utf8');
  printProposalSummary(proposal);
  console.log(`\nWrote ${path.relative(repoRoot, outPath)}`);
  console.log('Review/edit the proposal, then run cut-release with --from-proposal --execute.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
