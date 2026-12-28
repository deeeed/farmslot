#!/usr/bin/env node
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendWorkspaceCutWrites,
  assertPendingBulletsCovered,
  planNpmCohortCut,
} from './lib/cut-planner.mjs';
import { resolveLockstepCohort } from './lib/lockstep-cohort.mjs';
import { versionBeforePreBump } from './lib/pre-bumped.mjs';
import { GATEWAY_API_DOC } from './lib/release-only.mjs';
import { loadWorkspacePackages } from './lib/workspace-utils.mjs';
import { readChangelogWithFragments } from './changelog-fragments.mjs';
import { buildProposal, optionValue } from './curate-changelog.mjs';
import {
  bumpSemver,
  compareSemver,
  parseBullets,
  unreleasedMeaningfulBullets,
} from './parse-changelog.mjs';
import { publishableWorkspaces, resolveReleaseGroup } from './release-groups.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VALID_BUMPS = new Set(['patch', 'minor', 'major']);
const PROTOCOL_VERSION_SOURCE = 'packages/protocol/src/version.ts';

export function parseCutArgs(argv) {
  const bump = optionValue(argv, '--bump') ?? 'patch';
  if (!VALID_BUMPS.has(bump)) {
    throw new Error(`Invalid --bump '${bump}' (expected patch, minor, or major)`);
  }
  return {
    group: optionValue(argv, '--group') ?? null,
    bump,
    assist: argv.includes('--assist'),
    execute: argv.includes('--execute'),
    proposalPath: optionValue(argv, '--from-proposal') ?? null,
    dryRun: !argv.includes('--execute'),
  };
}

function loadProposal(proposalPath) {
  const absolute = path.resolve(repoRoot, proposalPath);
  return JSON.parse(readFileSync(absolute, 'utf8'));
}

export function validateProposal(proposal, groupId, options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const group = resolveReleaseGroup(groupId);
  const groupWorkspaces =
    groupId === 'npm' && options.repoRoot
      ? publishableWorkspaces(path.join(root, 'packages'))
      : group.workspaces;
  if (proposal.group !== groupId) {
    throw new Error(`Proposal group '${proposal.group}' does not match '${groupId}'`);
  }
  if (!VALID_BUMPS.has(proposal.bump)) {
    throw new Error(`Proposal bump '${proposal.bump}' must be patch, minor, or major`);
  }
  const allowed = new Set(groupWorkspaces);
  const proposalDirs = Object.keys(proposal.workspaces ?? {});
  const unknown = proposalDirs.filter((dir) => !allowed.has(dir));
  if (unknown.length > 0) {
    throw new Error(
      `Proposal workspaces [${unknown.join(', ')}] are not in release group '${groupId}'`,
    );
  }
  for (const dir of groupWorkspaces) {
    const entry = proposal.workspaces[dir];
    if (!entry) {
      throw new Error(`Proposal missing required workspace entry: ${dir}`);
    }
    if (entry.bump !== undefined && !VALID_BUMPS.has(entry.bump)) {
      throw new Error(`Proposal bump '${entry.bump}' for ${dir} must be patch, minor, or major`);
    }
  }
  if (proposal.cohortSeeds !== undefined) {
    if (!Array.isArray(proposal.cohortSeeds)) {
      throw new Error('Proposal cohortSeeds must be an array of workspace directories');
    }
    const invalidSeeds = proposal.cohortSeeds.filter((dir) => !allowed.has(dir));
    if (invalidSeeds.length > 0) {
      throw new Error(
        `Proposal cohortSeeds [${invalidSeeds.join(', ')}] are not in release group '${groupId}'`,
      );
    }
  }
  if (groupId === 'npm' && proposal.workspaces['packages/protocol']?.include?.length > 0) {
    const hostedOnly = resolveReleaseGroup('hosted-cc').workspaces.filter(
      (dir) => dir !== 'packages/protocol',
    );
    const pendingHosted = hostedOnly.filter((dir) => {
      const { content } = readChangelogWithFragments(path.join(root, dir));
      return unreleasedMeaningfulBullets(content).length > 0;
    });
    if (pendingHosted.length > 0) {
      throw new Error(
        `Cut hosted-cc before npm while protocol changes are pending; unreleased hosted workspaces: ${pendingHosted.join(', ')}`,
      );
    }
  }
}

export function protocolVersionFromSource(content) {
  const match = content.match(/export const PROTOCOL_VERSION = '([^']+)';/);
  if (!match)
    throw new Error('Failed to find PROTOCOL_VERSION in packages/protocol/src/version.ts');
  return match[1];
}

export function resolveProtocolPackageVersion(packageVersion, bump, protocolVersion) {
  const requested = bumpSemver(packageVersion, bump);
  return compareSemver(protocolVersion, requested) > 0 ? protocolVersion : requested;
}

/**
 * The writes a protocol release makes beside the package: PROTOCOL_VERSION in
 * the source, and the generated gateway API reference's version line, the one
 * line of it the version moves (`yarn docs:gateway-api` writes the rest). Paths
 * are repo-relative. Refuses a downgrade, and a reference without the line.
 */
export function planProtocolVersion({ versionSource, gatewayDoc, protocolVersion }) {
  const currentProtocolVersion = protocolVersionFromSource(versionSource);
  if (compareSemver(currentProtocolVersion, protocolVersion) > 0) {
    throw new Error(
      `Refusing to downgrade PROTOCOL_VERSION ${currentProtocolVersion} → ${protocolVersion}`,
    );
  }
  const versionLine = /^Protocol version: `[^`]+`$/m;
  if (!versionLine.test(gatewayDoc)) {
    throw new Error(
      `${GATEWAY_API_DOC} has no "Protocol version" line; run yarn docs:gateway-api, commit it, and cut again.`,
    );
  }
  const writes = [];
  const nextSource = versionSource.replace(
    /export const PROTOCOL_VERSION = '[^']+';/,
    `export const PROTOCOL_VERSION = '${protocolVersion}';`,
  );
  if (nextSource !== versionSource)
    writes.push({
      path: PROTOCOL_VERSION_SOURCE,
      content: nextSource,
      label: `PROTOCOL_VERSION → ${protocolVersion}`,
    });
  const nextDoc = gatewayDoc.replace(versionLine, `Protocol version: \`${protocolVersion}\``);
  if (nextDoc !== gatewayDoc)
    writes.push({
      path: GATEWAY_API_DOC,
      content: nextDoc,
      label: `${GATEWAY_API_DOC} → protocol ${protocolVersion}`,
    });
  return writes;
}

export function proposalCutDisposition(changelogContent, include, defer = []) {
  const pending = new Set(unreleasedMeaningfulBullets(changelogContent));
  const pendingCount = include.filter((bullet) => pending.has(bullet)).length;
  if (pendingCount === include.length) {
    // The cut deletes every fragment, so a note merged after curation must not be left out.
    assertPendingBulletsCovered(changelogContent, include, defer);
    return 'cut';
  }
  if (pendingCount > 0) {
    throw new Error('Release proposal only partially matches the current Unreleased section');
  }
  const archived = new Set(parseBullets(changelogContent));
  if (include.every((bullet) => archived.has(bullet))) return 'already-cut';
  throw new Error('Release proposal does not match the current changelog');
}

function resolveNextVersion(root, dir, pkg, bump) {
  const { content } = readChangelogWithFragments(path.join(root, dir));
  const previous = versionBeforePreBump(root, dir, pkg.version, content);
  if (previous) {
    const requested = bumpSemver(previous, bump);
    return compareSemver(pkg.version, requested) > 0 ? pkg.version : requested;
  }
  let nextVersion = bumpSemver(pkg.version, bump);
  if (dir === 'packages/protocol') {
    const versionSource = readFileSync(path.join(root, PROTOCOL_VERSION_SOURCE), 'utf8');
    nextVersion = resolveProtocolPackageVersion(
      pkg.version,
      bump,
      protocolVersionFromSource(versionSource),
    );
  }
  return nextVersion;
}

function classifyProposalWorkspaces({ root, packages, proposal, log }) {
  const selectedBumps = new Map();
  const directEntries = new Map();
  const idleEntries = new Map();
  const alreadyCutDirs = new Set();

  for (const [dir, entry] of Object.entries(proposal.workspaces)) {
    const pkg = packages.get(dir);
    if (!pkg) throw new Error(`Unknown workspace: ${dir}`);
    if (entry.bump !== undefined && !VALID_BUMPS.has(entry.bump)) {
      throw new Error(`Proposal bump '${entry.bump}' for ${dir} must be patch, minor, or major`);
    }
    const defer = entry.defer ?? [];
    if (entry.include?.length) {
      // Each PR's fragment joins the Unreleased section; the cut writes them in and deletes them.
      const { content, fragments } = readChangelogWithFragments(path.join(root, dir));
      if (proposalCutDisposition(content, entry.include, defer) === 'already-cut') {
        log(`[skip] ${dir} — proposal already cut`);
        alreadyCutDirs.add(dir);
        continue;
      }
      selectedBumps.set(dir, entry.bump ?? proposal.bump);
      directEntries.set(dir, {
        content,
        fragments,
        include: entry.include,
        defer,
        operatorSummary: entry.operatorSummary,
      });
    } else if (entry.bump) {
      const { content, fragments } = readChangelogWithFragments(path.join(root, dir));
      assertPendingBulletsCovered(content, [], defer);
      selectedBumps.set(dir, entry.bump);
      directEntries.set(dir, {
        content,
        fragments,
        include: [],
        defer,
        operatorSummary: entry.operatorSummary,
      });
    } else {
      idleEntries.set(dir, { defer, operatorSummary: entry.operatorSummary });
    }
  }

  return { selectedBumps, directEntries, idleEntries, alreadyCutDirs };
}

export function planCut(proposal, options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const log = options.log ?? ((line) => console.log(line));
  const packages = loadWorkspacePackages(root);
  const versionByDir = new Map();
  const writes = [];
  const commitParts = [];
  const plannedPackages = [];

  const { selectedBumps, directEntries, idleEntries, alreadyCutDirs } = classifyProposalWorkspaces({
    root,
    packages,
    proposal,
    log,
  });

  let publishCommands = [];

  if (proposal.group === 'npm') {
    publishCommands = planNpmCohortCut({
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
    });
  } else {
    for (const dir of Object.keys(proposal.workspaces)) {
      if (!selectedBumps.has(dir)) {
        if (!alreadyCutDirs.has(dir)) log(`[skip] ${dir} — no bullets to release`);
        continue;
      }
      const pkg = packages.get(dir);
      const bump = selectedBumps.get(dir);
      const direct = directEntries.get(dir);
      const nextVersion = resolveNextVersion(root, dir, pkg, bump);
      const include =
        direct.include.length > 0 ? direct.include : [`Cut ${pkg.name}@${nextVersion} release.`];
      versionByDir.set(dir, nextVersion);

      appendWorkspaceCutWrites({
        root,
        dir,
        pkg,
        bump,
        nextVersion,
        date,
        content: direct.content,
        fragments: direct.fragments,
        include,
        defer: direct.defer,
        operatorSummary: direct.operatorSummary,
        lockstep: false,
        triggeredBy: [],
        writes,
        commitParts,
        plannedPackages,
        log,
      });
    }

    if (proposal.group === 'hosted-cc' && versionByDir.has('packages/protocol')) {
      const affected = resolveLockstepCohort(packages, new Map(), {
        cohortSeeds: ['packages/protocol'],
      });
      if (affected.orderedDirs.length > 0) {
        log(
          `[note] packages/protocol bumped to ${versionByDir.get('packages/protocol')}; when publishing to npm, cut the npm group with cohortSeeds: ["packages/protocol"] to align ${affected.orderedDirs.length} publishable workspace:* dependent(s).`,
        );
      }
    }
  }

  const protocolVersion = versionByDir.get('packages/protocol');
  if (protocolVersion) {
    const plan = planProtocolVersion({
      versionSource: readFileSync(path.join(root, PROTOCOL_VERSION_SOURCE), 'utf8'),
      gatewayDoc: readFileSync(path.join(root, GATEWAY_API_DOC), 'utf8'),
      protocolVersion,
    });
    for (const write of plan) {
      writes.push({ path: path.join(root, write.path), content: write.content });
      log(`[plan] ${write.label}`);
    }
    if (plan.length === 0) log(`[skip] PROTOCOL_VERSION already ${protocolVersion}`);
  }

  return { writes, commitParts, plannedPackages, publishCommands };
}

export function applyCut(proposal, dryRun, options = {}) {
  const log = options.log ?? ((line) => console.log(line));
  const result = planCut(proposal, { ...options, log });
  if (!dryRun) {
    for (const write of result.writes) {
      if (write.remove) {
        rmSync(write.path);
      } else {
        mkdirSync(path.dirname(write.path), { recursive: true });
        writeFileSync(write.path, write.content, 'utf8');
      }
    }
  }
  if (result.publishCommands.length > 0) {
    log('\nPublish order (topological):');
    for (const command of result.publishCommands) log(`  ${command}`);
  }
  if (result.commitParts.length > 0) {
    log(`\nSuggested commit: chore(release): cut ${result.commitParts.join(', ')}`);
  } else {
    log('\nNo release changes planned.');
  }
  return result;
}

function main() {
  let args;
  try {
    args = parseCutArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (!args.group) {
    console.error(
      'Usage: node scripts/release/cut-release.mjs --group <id> [--assist] [--bump patch|minor|major] [--from-proposal path] [--execute]',
    );
    process.exit(1);
  }

  resolveReleaseGroup(args.group);

  if (args.assist) {
    const proposal = buildProposal({ groupId: args.group, bump: args.bump });
    const outPath = path.join(repoRoot, '.release-cut', 'proposal.json');
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(proposal, null, 2)}\n`, 'utf8');
    console.log(`Wrote ${path.relative(repoRoot, outPath)}`);
    console.log(
      'Review the proposal, then re-run with --from-proposal .release-cut/proposal.json --execute',
    );
    return;
  }

  if (!args.proposalPath) {
    console.error('Refusing to cut without a reviewed proposal. Run with --assist first.');
    process.exit(1);
  }

  try {
    const proposal = loadProposal(args.proposalPath);
    validateProposal(proposal, args.group);
    applyCut(proposal, args.dryRun);
    if (args.dryRun) console.log('\nDry-run only. Pass --execute to write files.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
