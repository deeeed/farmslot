#!/usr/bin/env node
// Single-Mac local eval preflight: probes this host and prints a capacity plan.
// Zero dependencies. `planLocalEval` is pure so tests feed it explicit host facts.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const GIB = 1024 ** 3;

/** Memory kept for macOS, the gateway, and the editor/browser the engineer already runs. */
export const HOST_RESERVE_GB = 6;
/**
 * One eval trial: agent CLI, dependency install/build, one test browser or simulator, and the
 * first-output judge, which runs on the trial's own slot.
 */
export const SLOT_GB = 7;
/** Repository engines floor (`>=22.12.0`). */
const MIN_NODE = [22, 12];

function gb(bytes) {
  return Math.round((bytes / GIB) * 10) / 10;
}

function nodeAtLeast(version, [major, minor]) {
  const [maj, min] = String(version).replace(/^v/, '').split('.').map(Number);
  return maj > major || (maj === major && min >= minor);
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
 *   pool?: { max_concurrent_runs?: number } | null,
 * }} host
 */
export function planLocalEval(host) {
  const localModelGb = Math.max(0, host.localModelGb ?? 0);
  const totalGb = gb(host.totalMemBytes);
  const budgetGb = totalGb - HOST_RESERVE_GB - localModelGb;
  const maxConcurrentTrials = Math.max(0, Math.floor(budgetGb / SLOT_GB));

  const blockers = [];
  const warnings = [];
  if (!nodeAtLeast(host.nodeVersion, MIN_NODE)) {
    blockers.push(`node ${host.nodeVersion} < ${MIN_NODE.join('.')}`);
  }
  if (!host.hasGit) blockers.push('git not found on PATH');
  if (maxConcurrentTrials < 1) {
    blockers.push(
      `${totalGb} GB total leaves ${Math.max(0, budgetGb)} GB after reserves; one trial needs ${SLOT_GB} GB`,
    );
  }

  const profiles = {
    proof: maxConcurrentTrials >= 1,
    // dev/fix-bug capsule trials need macOS Seatbelt; proof trials do not.
    devCapsule: maxConcurrentTrials >= 1 && host.platform === 'darwin' && host.hasSandboxExec,
  };
  if (profiles.proof && !profiles.devCapsule) {
    warnings.push(
      'sandbox-exec unavailable: dev/fix-bug capsule trials will refuse; proof trials still run',
    );
  }

  const poolRuns = host.pool?.max_concurrent_runs;
  if (host.pool && maxConcurrentTrials >= 1) {
    if (poolRuns === undefined) {
      warnings.push(`pool has no max_concurrent_runs; set it to ${maxConcurrentTrials}`);
    } else if (poolRuns > maxConcurrentTrials) {
      warnings.push(`pool max_concurrent_runs ${poolRuns} exceeds plan ${maxConcurrentTrials}`);
    }
  }

  return {
    schema: 'local-eval-preflight/2',
    ok: blockers.length === 0,
    host: { platform: host.platform, totalGb, localModelGb, node: host.nodeVersion },
    plan: {
      maxConcurrentTrials,
      // A blocked host gets no pool advice: max_concurrent_runs has a schema minimum of 1.
      poolPatch: maxConcurrentTrials >= 1 ? { max_concurrent_runs: maxConcurrentTrials } : null,
    },
    profiles,
    blockers,
    warnings,
  };
}

function valueOf(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseArgs(argv) {
  const args = { pool: '', localModelGb: 0, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--pool') args.pool = valueOf(argv, i++, arg);
    else if (arg === '--local-model-gb') args.localModelGb = Number(valueOf(argv, i++, arg));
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
    `plan: at most ${report.plan.maxConcurrentTrials} concurrent trial(s)`,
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

// Compare real paths: a symlinked install keeps the link in argv[1] while Node resolves the module.
const entry = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (entry === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`local-eval-preflight: ${error.message}\n`);
    process.exitCode = 1;
  }
}
