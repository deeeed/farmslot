#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path, { dirname } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { acquireHostLease } from './lib/host-lease.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const defaultRepoRoot = path.resolve(dirname(scriptPath), '../..');

const WORKSPACE_BUILD_STEP = /^yarn\s+workspace\s+(@farmslot\/[a-z0-9-]+)\s+build$/;
// Heaviest workspaces first to minimize tail latency under bounded concurrency.
const HEAVY_WORKSPACES = [
  '@farmslot/gateway',
  '@farmslot/mobile',
  '@farmslot/command-center-ui',
  '@farmslot/agent-runtime',
  '@farmslot/node',
  '@farmslot/cli',
  '@farmslot/adapter-web',
  '@farmslot/protocol',
];

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function splitAndSegments(script) {
  return script
    .split('&&')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Expand a workspace's `typecheck` script into:
 * - `buildPrereqs`: external `@farmslot/*` workspaces that must be built first
 * - `commands`: shell-free command steps (`tsc` or shell fallback) to run in the workspace
 */
export function expandWorkspaceTypecheckScript(pkg, fallbackConfig = 'tsconfig.json') {
  const rawScript = pkg.scripts?.typecheck?.trim();
  const buildPrereqs = [];
  const rawSteps = [];

  const collect = (script) => {
    for (const segment of splitAndSegments(script)) {
      const wsBuild = WORKSPACE_BUILD_STEP.exec(segment);
      if (wsBuild) {
        if (!buildPrereqs.includes(wsBuild[1])) buildPrereqs.push(wsBuild[1]);
        continue;
      }
      if (segment === 'yarn build' && pkg.name && pkg.scripts?.build) {
        // Defer self-builds (such as adapter-web before consumer typecheck) to build-dist-atomic
        // so live readers never observe a missing dist/ directory.
        if (!buildPrereqs.includes(pkg.name)) buildPrereqs.push(pkg.name);
        continue;
      }
      rawSteps.push(segment);
    }
  };

  if (rawScript) {
    collect(rawScript);
  } else {
    rawSteps.push(`tsc --noEmit --project ${fallbackConfig}`);
  }

  return { buildPrereqs, steps: rawSteps };
}

function workspaceDirsFromRoot(repoRoot) {
  const rootPkg = readJson(path.join(repoRoot, 'package.json'));
  const dirs = [];
  for (const pattern of rootPkg.workspaces ?? []) {
    if (pattern.endsWith('/*')) {
      const base = pattern.slice(0, -2);
      const baseDir = path.join(repoRoot, base);
      if (!existsSync(baseDir)) continue;
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const rel = `${base}/${entry.name}`;
        if (existsSync(path.join(repoRoot, rel, 'package.json'))) dirs.push(rel);
      }
    } else if (existsSync(path.join(repoRoot, pattern, 'package.json'))) {
      dirs.push(pattern);
    }
  }
  return [...new Set(dirs)].sort();
}

function readTsconfigPaths(tsconfigPath) {
  if (!existsSync(tsconfigPath)) return new Set();
  try {
    const raw = readFileSync(tsconfigPath, 'utf8');
    // Strip simple line comments so tsconfig files with comments parse cleanly.
    const cleaned = raw.replace(/^\s*\/\/.*$/gm, '');
    const parsed = JSON.parse(cleaned);
    return new Set(Object.keys(parsed.compilerOptions?.paths ?? {}));
  } catch {
    return new Set();
  }
}

function hasPathMapping(mappedPaths, pkgName) {
  return mappedPaths.has(pkgName) || mappedPaths.has(`${pkgName}/*`);
}

function workspaceExportsDist(pkg) {
  const exportsText = JSON.stringify(pkg.exports ?? '') + String(pkg.types ?? '');
  return Boolean(pkg.scripts?.build && exportsText.includes('dist/'));
}

export function discoverTypecheckWorkspaces(repoRoot = defaultRepoRoot) {
  const allPackages = new Map();
  for (const dir of workspaceDirsFromRoot(repoRoot)) {
    const pkg = readJson(path.join(repoRoot, dir, 'package.json'));
    const name = pkg.name || dir;
    allPackages.set(name, { name, dir, pkg });
  }

  const workspaces = [];
  for (const { name, dir, pkg } of allPackages.values()) {
    // apps/command-center is a legacy meta-aggregator whose sub-workspaces are discovered directly.
    if (dir === 'apps/command-center') continue;
    const tsconfigPath = path.join(repoRoot, dir, 'tsconfig.json');
    if (!existsSync(tsconfigPath)) continue;
    const { buildPrereqs, steps } = expandWorkspaceTypecheckScript(pkg);
    const mappedPaths = readTsconfigPaths(tsconfigPath);
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    for (const depName of Object.keys(deps)) {
      const target = allPackages.get(depName);
      if (!target || depName === name) continue;
      if (workspaceExportsDist(target.pkg) && !hasPathMapping(mappedPaths, depName)) {
        if (!buildPrereqs.includes(depName)) buildPrereqs.push(depName);
      }
    }
    workspaces.push({ name, dir, buildPrereqs, steps });
  }
  return workspaces.sort((a, b) => {
    const aRank = HEAVY_WORKSPACES.indexOf(a.name);
    const bRank = HEAVY_WORKSPACES.indexOf(b.name);
    if (aRank !== -1 || bRank !== -1) {
      if (aRank === -1) return 1;
      if (bRank === -1) return -1;
      return aRank - bRank;
    }
    return a.name.localeCompare(b.name);
  });
}

function resolveTscBin(repoRoot, workspaceDir) {
  for (const pkgRel of [
    path.join(workspaceDir, 'package.json'),
    'apps/command-center/package.json',
  ]) {
    const pkgAbs = path.join(repoRoot, pkgRel);
    if (!existsSync(pkgAbs)) continue;
    try {
      const req = createRequire(pkgAbs);
      return req.resolve('typescript/bin/tsc');
    } catch {
      // try fallback
    }
  }
  return null;
}

function spawnAsync(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      resolve({ status: 1, stdout, stderr: `${stderr}\n${error.message}`.trim() });
    });
    child.on('close', (code, signal) => {
      resolve({
        status: code ?? (signal ? 1 : 0),
        stdout,
        stderr,
      });
    });
  });
}

async function runWorkspaceStep(step, { repoRoot, workspaceDir, tscBin }) {
  const cwd = path.join(repoRoot, workspaceDir);
  // Fast direct execution for simple `tsc ...` invocations without spawning yarn/bash.
  if (/^tsc(?:\s|$)/.test(step) && !/[|;&><$`"'\\]/.test(step) && tscBin) {
    const args = step.split(/\s+/).slice(1);
    return spawnAsync(process.execPath, [tscBin, ...args], { cwd });
  }
  const pathEntries = [
    path.join(cwd, 'node_modules/.bin'),
    path.join(repoRoot, 'node_modules/.bin'),
    process.env.PATH ?? '',
  ].filter(Boolean);
  return spawnAsync('bash', ['-e', '-o', 'pipefail', '-c', step], {
    cwd,
    env: { ...process.env, PATH: pathEntries.join(path.delimiter) },
  });
}

async function runWorkspaceTypecheck(workspace, repoRoot) {
  const startedAt = Date.now();
  const tscBin = resolveTscBin(repoRoot, workspace.dir);
  let combinedOutput = '';
  for (const step of workspace.steps) {
    const result = await runWorkspaceStep(step, {
      repoRoot,
      workspaceDir: workspace.dir,
      tscBin,
    });
    if (result.stdout) combinedOutput += result.stdout;
    if (result.stderr) combinedOutput += result.stderr;
    if (result.status !== 0) {
      return {
        workspace,
        ok: false,
        status: result.status,
        durationMs: Date.now() - startedAt,
        output: combinedOutput.trim(),
      };
    }
  }
  return {
    workspace,
    ok: true,
    status: 0,
    durationMs: Date.now() - startedAt,
    output: combinedOutput.trim(),
  };
}

export async function runWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export function parseCliArgs(argv) {
  const defaultConcurrency = Math.min(
    4,
    Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4),
  );
  let concurrency = defaultConcurrency;
  let list = false;
  let skipPrereqs = false;
  const only = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') {
      list = true;
    } else if (arg === '--skip-prereqs') {
      skipPrereqs = true;
    } else if (arg === '--concurrency' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --concurrency value: ${argv[i]}`);
      }
      concurrency = parsed;
    } else if (arg.startsWith('--concurrency=')) {
      const parsed = Number.parseInt(arg.slice('--concurrency='.length), 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --concurrency value: ${arg}`);
      }
      concurrency = parsed;
    } else if (arg === '--only' && argv[i + 1]) {
      only.push(
        ...argv[++i]
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      );
    } else if (arg.startsWith('--only=')) {
      only.push(
        ...arg
          .slice('--only='.length)
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      );
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { concurrency, list, skipPrereqs, only };
}

async function runBuildPrereqs(workspaces, repoRoot) {
  const prereqs = [...new Set(workspaces.flatMap((ws) => ws.buildPrereqs))];
  if (prereqs.length === 0) return true;

  const atomicBuilder = path.join(repoRoot, 'scripts/build-dist-atomic.mjs');
  const startedAt = Date.now();
  const result = await spawnAsync(process.execPath, [atomicBuilder, repoRoot, ...prereqs], {
    cwd: repoRoot,
  });
  if (result.status !== 0) {
    process.stderr.write(
      `\n[typecheck] atomic prerequisite build failed for ${prereqs.join(', ')} (${Date.now() - startedAt}ms):\n`,
    );
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return false;
  }
  console.log(
    `[typecheck] verified/built ${prereqs.length} atomic prerequisite(s) (${prereqs.join(', ')}) in ${Date.now() - startedAt}ms`,
  );
  return true;
}

async function main() {
  const startedAt = Date.now();
  const options = parseCliArgs(process.argv.slice(2));
  const repoRoot = defaultRepoRoot;
  let workspaces = discoverTypecheckWorkspaces(repoRoot);

  if (options.only.length > 0) {
    const filter = new Set(options.only);
    workspaces = workspaces.filter((ws) => filter.has(ws.name) || filter.has(ws.dir));
    if (workspaces.length === 0) {
      console.error(
        `[typecheck] no matching TypeScript workspaces for --only=${options.only.join(',')}`,
      );
      process.exit(1);
    }
  }

  if (options.list) {
    for (const ws of workspaces) {
      console.log(`${ws.name}\t${ws.dir}\t${ws.steps.join(' && ')}`);
    }
    return;
  }

  acquireHostLease();

  // Keep the command-center auto-recovery authority contract check covered by root `yarn typecheck`.
  const authorityScript = path.join(
    repoRoot,
    'apps/command-center/scripts/check-auto-recovery-authority.sh',
  );
  if (options.only.length === 0 && existsSync(authorityScript)) {
    const authority = await spawnAsync('bash', [authorityScript], { cwd: repoRoot });
    if (authority.status !== 0) {
      process.stderr.write('[typecheck] check-auto-recovery-authority failed:\n');
      if (authority.stdout) process.stderr.write(authority.stdout);
      if (authority.stderr) process.stderr.write(authority.stderr);
      process.exit(authority.status);
    }
  }

  if (!options.skipPrereqs) {
    const built = await runBuildPrereqs(workspaces, repoRoot);
    if (!built) process.exit(1);
  }

  console.log(
    `[typecheck] checking ${workspaces.length} TypeScript workspace(s) with concurrency=${options.concurrency}...`,
  );

  const results = await runWithConcurrency(workspaces, options.concurrency, async (workspace) => {
    const result = await runWorkspaceTypecheck(workspace, repoRoot);
    const label = result.ok ? 'PASS' : 'FAIL';
    console.log(`[typecheck] ${label} ${workspace.name} (${result.durationMs}ms)`);
    return result;
  });

  const failures = results.filter((entry) => !entry.ok);
  if (failures.length > 0) {
    console.error(`\n[typecheck] ${failures.length} workspace(s) failed:`);
    for (const failure of failures) {
      console.error(`\n--- ${failure.workspace.name} (${failure.workspace.dir}) ---`);
      if (failure.output) console.error(failure.output);
    }
    process.exit(1);
  }

  console.log(
    `[typecheck] passed ${workspaces.length}/${workspaces.length} TypeScript workspaces in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  await main();
}
