#!/usr/bin/env node
// Single-Mac local eval preflight: probes this host and prints a capacity plan.
// Zero dependencies. `planLocalEval` is pure so tests feed it explicit host facts.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const GIB = 1024 ** 3;

/** Memory kept for macOS, the gateway, and the editor/browser the engineer already runs. */
export const HOST_RESERVE_GB = 6;
/** One worker slot: agent CLI, dependency install/build, one test browser or simulator. */
export const SLOT_GB = 6;
/** One static review workspace for the first-output judge (hosted model, no build). */
export const REVIEW_GB = 2;
const MIN_NODE_MAJOR = 22;

function gb(bytes) {
  return Math.round((bytes / GIB) * 10) / 10;
}

/**
 * Pure capacity plan for one machine.
 * @param {{
 *   platform: string,
 *   totalMemBytes: number,
 *   nodeVersion: string,
 *   hasGit: boolean,
 *   hasSandboxExec: boolean,
 *   localModelGb?: number,
 *   pool?: { max_concurrent_runs?: number, review_workspaces?: { max_concurrent?: number } } | null,
 * }} host
 */
export function planLocalEval(host) {
  const localModelGb = Math.max(0, host.localModelGb ?? 0);
  const totalGb = gb(host.totalMemBytes);
  const budgetGb = totalGb - HOST_RESERVE_GB - localModelGb;
  // Matches the pool schema default for review_workspaces: 1 up to 32 GB, otherwise 2.
  const reviewWorkspaces =
    budgetGb < SLOT_GB + REVIEW_GB
      ? 0
      : totalGb > 32 && budgetGb >= SLOT_GB + 2 * REVIEW_GB
        ? 2
        : 1;
  const maxConcurrentRuns = Math.max(
    0,
    Math.floor((budgetGb - reviewWorkspaces * REVIEW_GB) / SLOT_GB),
  );

  const blockers = [];
  const warnings = [];
  const nodeMajor = Number.parseInt(String(host.nodeVersion).replace(/^v/, ''), 10);
  if (!(nodeMajor >= MIN_NODE_MAJOR)) blockers.push(`node ${host.nodeVersion} < ${MIN_NODE_MAJOR}`);
  if (!host.hasGit) blockers.push('git not found on PATH');
  if (maxConcurrentRuns < 1) {
    blockers.push(
      `${totalGb} GB total leaves ${Math.max(0, budgetGb)} GB after reserves; one slot needs ${SLOT_GB} GB`,
    );
  }

  const profiles = {
    proof: maxConcurrentRuns >= 1,
    // dev/fix-bug capsule trials need macOS Seatbelt; proof trials do not.
    devCapsule: maxConcurrentRuns >= 1 && host.platform === 'darwin' && host.hasSandboxExec,
  };
  if (!profiles.devCapsule && profiles.proof) {
    warnings.push(
      'sandbox-exec unavailable: dev/fix-bug capsule trials will refuse; proof trials still run',
    );
  }

  const pool = host.pool;
  if (pool) {
    const poolRuns = pool.max_concurrent_runs;
    if (poolRuns === undefined) {
      warnings.push(`pool has no max_concurrent_runs; set it to ${maxConcurrentRuns}`);
    } else if (poolRuns > maxConcurrentRuns) {
      warnings.push(`pool max_concurrent_runs ${poolRuns} exceeds plan ${maxConcurrentRuns}`);
    }
    const poolReviews = pool.review_workspaces?.max_concurrent;
    if (poolReviews !== undefined && poolReviews > reviewWorkspaces) {
      warnings.push(
        `pool review_workspaces.max_concurrent ${poolReviews} exceeds plan ${reviewWorkspaces}`,
      );
    }
  }

  return {
    schema: 'local-eval-preflight/1',
    ok: blockers.length === 0,
    host: { platform: host.platform, totalGb, localModelGb, node: host.nodeVersion },
    plan: {
      maxConcurrentRuns,
      reviewWorkspaces,
      suiteCap: maxConcurrentRuns,
      poolPatch: {
        max_concurrent_runs: Math.max(1, maxConcurrentRuns),
        review_workspaces: { max_concurrent: reviewWorkspaces },
      },
    },
    profiles,
    blockers,
    warnings,
  };
}

function parseArgs(argv) {
  const args = { pool: '', localModelGb: 0, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--pool') args.pool = argv[++i] ?? '';
    else if (arg === '--local-model-gb') args.localModelGb = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isFinite(args.localModelGb) || args.localModelGb < 0) {
    throw new Error('--local-model-gb must be a non-negative number');
  }
  return args;
}

function probeHost(args) {
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
  return {
    platform: process.platform,
    totalMemBytes: os.totalmem(),
    nodeVersion: process.version,
    hasGit: git.status === 0,
    hasSandboxExec: existsSync('/usr/bin/sandbox-exec'),
    localModelGb: args.localModelGb,
    pool: args.pool ? JSON.parse(readFileSync(args.pool, 'utf8')) : null,
  };
}

function render(report) {
  const lines = [
    `local-eval preflight: ${report.ok ? 'ready' : 'blocked'}`,
    `host: ${report.host.platform}, ${report.host.totalGb} GB, node ${report.host.node}` +
      (report.host.localModelGb ? `, local model ${report.host.localModelGb} GB` : ''),
    `plan: ${report.plan.maxConcurrentRuns} worker slot(s), ${report.plan.reviewWorkspaces} review workspace(s), suite cap ${report.plan.suiteCap}`,
    `profiles: proof=${report.profiles.proof} dev/fix-bug capsule=${report.profiles.devCapsule}`,
    ...report.blockers.map((b) => `BLOCKER: ${b}`),
    ...report.warnings.map((w) => `warning: ${w}`),
  ];
  return `${lines.join('\n')}\n`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'usage: local-eval-preflight.mjs [--json] [--pool <pool.json>] [--local-model-gb <n>]\n',
    );
    return;
  }
  const report = planLocalEval(probeHost(args));
  process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : render(report));
  process.exitCode = report.ok ? 0 : 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`local-eval-preflight: ${error.message}\n`);
    process.exitCode = 1;
  }
}
