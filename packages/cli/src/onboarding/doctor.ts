// onboarding/doctor.ts — health checks for an installed farmslot workspace.
// Standalone `farmslot doctor`; install.sh / project add / update all end with it.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import type { GatewayListenInfo } from '@farmslot/protocol';
import {
  captureHelperPathInfo,
  type CaptureHelperSource,
} from '@farmslot/protocol/node/capture-helper-path';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import {
  extractGitHubOwnerFromRepo,
  GITHUB_ACCOUNTS_BY_OWNER_ENV,
  GitHubAccountRoutingError,
  githubAccountsRoutingPath,
  readLocalGitHubAccountRouting,
} from '@farmslot/protocol/node/github-account-routing';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';
import {
  evaluateProjectsReadiness,
  nodeRequiresProbe,
  type ReadinessCheck,
  type ReadinessReport,
} from '@farmslot/slot-config';

import { probeGatewayAuth } from '../gateway-auth.js';
import { probeLocalGatewayListen } from '../gateway-health.js';
import {
  DEFAULT_GATEWAY_PORT,
  loadProfiles,
  profilesPath,
  resolveEnvGatewayUrl,
  storedProfileCredential,
} from '../gateway-profiles.js';
import { GatewayService, type ServiceHost, systemServiceHost } from '../gateway-service.js';
import { resolveGatewayTls } from '../gateway-tls.js';
import {
  type BuildState,
  compiledEntryPath,
  serviceBuildState,
  sourceEntryPath,
  uiBuildState,
  uiDistIndex,
} from '../prod-runtime.js';

import { nodeFreshnessSections } from './doctor-node-freshness.js';
import { packDoctorChecks } from './pack.js';
import {
  filterPackParitySection,
  type PackParityReport,
  packParitySection,
  type PackParityVisibilityOptions,
} from './pack-parity.js';
import { readPool } from './pool-config.js';
import { checkPrereqs, commandPath, detectRunners, runnerHint } from './prereqs.js';
import { CLI_DEPENDENCY_BUILD_ARGS, PROD_RUNTIME_PACKAGES, UI_BUILD_ARGS } from './update.js';
import { readState, repoRoot, type Workspace, type WorkspaceState } from './workspace.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  /** True for non-fatal findings: shown as WARN, does not fail the report. */
  warn?: boolean;
  detail?: string;
  hint?: string;
}

export interface DoctorSection {
  title: string;
  checks: DoctorCheck[];
}

export interface DoctorReport {
  sections: DoctorSection[];
  ok: boolean;
  /** Structured per-pack parity findings behind the advisory "Pack parity" section. */
  packParity: PackParityReport[];
  /** Pack `requires` checks behind the "Readiness" section, from the shared evaluator. */
  readiness: ReadinessReport;
}

/** Fix command first, then guidance: doctor prints the hint as the fix line. */
export function readinessHint(check: ReadinessCheck): string | undefined {
  if (check.fix && check.hint) return `${check.fix}  (${check.hint})`;
  return check.fix ?? check.hint;
}

export function readinessSection(report: ReadinessReport): DoctorSection {
  if (report.projects.length === 0) {
    return {
      title: 'Readiness',
      checks: [
        {
          name: 'pack requires',
          ok: true,
          detail: `no project in ${report.projectsDir} declares requires`,
        },
      ],
    };
  }
  return {
    title: 'Readiness',
    checks: report.projects.flatMap((project) =>
      project.checks.map((check) => ({
        name: `${project.project}: ${check.kind} ${check.name}`,
        ok: check.status !== 'red',
        warn: check.status === 'yellow',
        detail: check.detail,
        hint: check.status === 'green' ? undefined : readinessHint(check),
      })),
    ),
  };
}

function prereqSection(): DoctorSection {
  const checks = checkPrereqs().map((p) => ({
    name: p.name,
    ok: p.ok,
    detail: p.detail,
    hint: p.hint,
  }));
  return { title: 'Prerequisites', checks };
}

function runnerSection(): DoctorSection {
  const runners = detectRunners();
  const anyAuthenticated = runners.some((r) => r.status === 'authenticated');
  // Individual runner problems stay visible as warnings once the ≥1
  // authenticated gate passes; the gate check carries the failure.
  const checks: DoctorCheck[] = runners.map((r) => ({
    name: r.name,
    ok: anyAuthenticated || r.status === 'authenticated',
    warn: r.status !== 'authenticated',
    detail:
      r.status === 'authenticated'
        ? 'authenticated'
        : r.status === 'inactive'
          ? 'on PATH but not signed in'
          : 'not found',
    hint: r.status === 'authenticated' ? undefined : runnerHint(r.name, r.status),
  }));
  checks.push({
    name: 'at least one authenticated runner',
    ok: anyAuthenticated,
    detail: anyAuthenticated
      ? runners
          .filter((r) => r.status === 'authenticated')
          .map((r) => r.name)
          .join(', ')
      : 'no authenticated agent runner',
    hint: anyAuthenticated
      ? undefined
      : 'install and sign in to one of: claude, codex, cursor-agent, grok',
  });
  return { title: 'Runners', checks };
}

function workspaceSection(ws: Workspace | null): {
  section: DoctorSection;
  state: WorkspaceState | null;
} {
  if (!ws) {
    // Plain dev checkout / legacy machine: prereq + runner health still matters,
    // a missing workspace is advice, not breakage.
    return {
      section: {
        title: 'Workspace',
        checks: [
          {
            name: 'workspace',
            ok: true,
            warn: true,
            detail: 'no workspace found (dev checkout mode)',
            hint: 'set FARMSLOT_WORKSPACE or run install.sh',
          },
        ],
      },
      state: null,
    };
  }
  const checks: DoctorCheck[] = [];
  for (const [name, dir] of [
    ['farmslot clone', ws.farmslotDir],
    ['repos dir', ws.reposDir],
    ['runs dir', ws.runsDir],
  ] as const) {
    checks.push({
      name,
      ok: existsSync(dir),
      detail: dir,
      hint: existsSync(dir) ? undefined : 're-run install.sh to repair the workspace layout',
    });
  }
  let state: WorkspaceState | null = null;
  try {
    state = readState(ws);
    checks.push({
      name: 'state file',
      ok: state !== null,
      detail: ws.statePath,
      hint: state === null ? 're-run install.sh to initialize state.json' : undefined,
    });
  } catch (err) {
    checks.push({
      name: 'state file',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      hint: 're-run install.sh to repair state.json',
    });
  }
  const resolvedHome = farmslotHome();
  // Compare via the shared resolver (expands tilde) + resolve() so a trailing slash or a
  // tilde/relative persisted value is not a false divergence.
  const homeMismatch =
    state?.home_dir != null &&
    resolve(farmslotHome({ FARMSLOT_HOME: state.home_dir } as NodeJS.ProcessEnv)) !==
      resolve(resolvedHome);
  checks.push({
    name: 'home',
    ok: true,
    warn: homeMismatch,
    detail: homeMismatch
      ? `${resolvedHome} (install-time home was ${state?.home_dir})`
      : resolvedHome,
    hint: homeMismatch
      ? 'FARMSLOT_HOME overrides the install-time home; unset it or re-run install.sh to realign'
      : undefined,
  });
  return { section: { title: 'Workspace', checks }, state };
}

const oneCheck = (title: string, check: DoctorCheck): DoctorSection => ({ title, checks: [check] });

export function poolSection(ws: Workspace | null, state: WorkspaceState | null): DoctorSection {
  if (!ws || !state) {
    return oneCheck('Pool', {
      name: 'pool config',
      ok: !ws,
      warn: !ws,
      detail: ws ? 'skipped (no workspace state)' : 'skipped (dev checkout mode)',
    });
  }
  const poolPath = resolve(ws.farmslotDir, state.pool_file);
  if (!existsSync(poolPath)) {
    return oneCheck('Pool', {
      name: 'pool config',
      ok: false,
      detail: `${poolPath} not found`,
      hint: 're-run install.sh to generate the pool file',
    });
  }
  try {
    const pool = readPool(poolPath);
    return {
      title: 'Pool',
      checks: [
        {
          name: 'pool config',
          ok: true,
          detail: `${state.pool_file} (machine ${pool.machine}, ${pool.slots.length} slot${pool.slots.length === 1 ? '' : 's'}, schema v${pool.schema_version ?? 0})`,
        },
        // Naming policy must not prevent teardown from reading structurally valid slots.
        ...pool.slots.flatMap((slot) =>
          /\d+\.\d+\.\d+/.test(slot.repo) ||
          /(?:^|\D)\d{4}[-_/.]?(?:0[1-9]|1[0-2])[-_/.]?(?:0[1-9]|[12]\d|3[01])(?:\D|$)/.test(
            slot.repo,
          )
            ? [
                {
                  name: 'slot repo path',
                  ok: false,
                  detail: `${slot.id}: '${slot.repo}' contains a release version or date`,
                  hint: 'After releasing the slot and its open processes, rename the checkout to a stable path and update its pool repo field.',
                },
              ]
            : [],
        ),
      ],
    };
  } catch (err) {
    return oneCheck('Pool', {
      name: 'pool config',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      hint: 'fix the listed fields or re-run farmslot update',
    });
  }
}

function packSection(ws: Workspace | null, state: WorkspaceState | null): DoctorSection {
  if (!ws || !state) {
    return oneCheck('Packs', {
      name: 'packs',
      ok: !ws,
      warn: !ws,
      detail: ws ? 'skipped (no workspace state)' : 'skipped (dev checkout mode)',
    });
  }
  const names = Object.keys(state.packs);
  if (names.length === 0) {
    return {
      title: 'Packs',
      checks: [
        { name: 'packs', ok: true, detail: 'none registered (farmslot project add <pack>)' },
      ],
    };
  }
  const checks: DoctorCheck[] = [];
  const poolPath = resolve(ws.farmslotDir, state.pool_file);
  let slotIds = new Set<string>();
  try {
    slotIds = new Set(readPool(poolPath).slots.map((s) => s.id));
  } catch (err) {
    // The Pool section reports the root cause; record it here so pack checks
    // explain WHY every slot looks missing instead of silently failing.
    checks.push({
      name: 'pool readable',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      hint: 'fix the pool config (see the Pool section)',
    });
  }
  checks.push(...packDoctorChecks(ws.root, ws.projectsDir, state.packs, slotIds));
  return { title: 'Packs', checks };
}

/** Path-boundary-safe containment: /a/b contains /a/b and /a/b/c, not /a/bc. */
function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function cliSection(ws: Workspace | null, state: WorkspaceState | null): DoctorSection {
  const checks: DoctorCheck[] = [];
  const root = ws?.farmslotDir;
  if (!root) {
    return {
      title: 'CLI',
      checks: [{ name: 'cli', ok: true, warn: true, detail: 'skipped (dev checkout mode)' }],
    };
  }
  const nodeModules = join(root, 'node_modules');
  const depsInstalled = existsSync(nodeModules);
  checks.push({
    name: 'dependencies installed',
    ok: depsInstalled,
    detail: depsInstalled ? nodeModules : 'node_modules missing',
    hint: depsInstalled ? undefined : `run: yarn --cwd ${root} install`,
  });
  const protocolDist = join(root, 'packages', 'protocol', 'dist', 'index.js');
  const agentRuntimeDist = join(root, 'packages', 'agent-runtime', 'dist', 'index.js');
  const harnessDist = join(root, 'packages', 'recipe-runner', 'dist', 'index.js');
  const built = [protocolDist, agentRuntimeDist, harnessDist].every((p) => existsSync(p));
  checks.push({
    name: 'workspace packages built',
    ok: built,
    detail: built ? 'protocol + agent-runtime + recipe-runner dist present' : 'missing dist output',
    hint: built ? undefined : `run: yarn --cwd ${root} ${CLI_DEPENDENCY_BUILD_ARGS.join(' ')}`,
  });
  if (depsInstalled) {
    const lock = join(root, 'yarn.lock');
    const stateFile = join(nodeModules, '.yarn-state.yml');
    const fresh =
      existsSync(lock) &&
      existsSync(stateFile) &&
      statSync(stateFile).mtimeMs >= statSync(lock).mtimeMs;
    // Recoverable advice, not breakage — stale deps warn instead of failing
    // an otherwise-successful command.
    checks.push({
      name: 'install fresh',
      ok: true,
      warn: !fresh,
      detail: fresh ? 'node_modules newer than yarn.lock' : 'yarn.lock changed since last install',
      hint: fresh ? undefined : 'run: farmslot update',
    });
  }
  // Follow symlink chains (bounded) — a single readlink misreports
  // link → link → workspace as "outside this workspace".
  const resolveLink = (p: string): string => {
    let current = p;
    for (let depth = 0; depth < 10 && lstatSync(current).isSymbolicLink(); depth++) {
      current = resolve(join(current, '..'), readlinkSync(current));
    }
    return current;
  };

  // This workspace's own install-time symlink (state.bin_dir/farmslot). A valid one
  // means the install succeeded even if a *different* farmslot is earlier on PATH.
  const installedLink = state?.bin_dir ? join(state.bin_dir, 'farmslot') : null;
  const ownLinkOk =
    installedLink !== null &&
    existsSync(installedLink) &&
    isInside(resolveLink(installedLink), root);

  const binPath = commandPath('farmslot');
  const binTarget = binPath ? resolveLink(binPath) : null;
  if (binPath && binTarget && isInside(binTarget, root)) {
    checks.push({ name: 'farmslot on PATH', ok: true, detail: binPath });
  } else if (ownLinkOk) {
    // The workspace symlink is valid; PATH either resolves to a different farmslot
    // first (custom BIN_DIR) or isn't updated yet. Warn with guidance — never fail,
    // so a custom install location cannot abort install.sh at the doctor gate.
    checks.push({
      name: 'farmslot on PATH',
      ok: true,
      warn: true,
      detail: binPath
        ? `${binPath} -> ${binTarget} (a different farmslot is first on PATH; this workspace: ${installedLink})`
        : `${installedLink} exists but ${state?.bin_dir} is not on PATH`,
      hint: `to use this workspace's CLI, put ${state?.bin_dir} ahead on your PATH: export PATH='${(state?.bin_dir ?? '').replace(/'/g, "'\\''")}':"$PATH"`,
    });
  } else {
    checks.push({
      name: 'farmslot on PATH',
      ok: false,
      detail: binPath ? `${binPath} -> ${binTarget} (outside this workspace)` : 'not found',
      hint: 're-run install.sh to create/repoint the symlink',
    });
  }
  return { title: 'CLI', checks };
}

function prodRuntimeSkipReasons(
  home: string,
  hasLocalService: boolean,
  env: NodeJS.ProcessEnv,
): { runtime: string | null; ui: string | null } {
  // Match install.sh (`[ -n "${FARMSLOT_MINIMAL:-}" ]`) — non-empty value skips local builds.
  if (env.FARMSLOT_MINIMAL) return { runtime: 'FARMSLOT_MINIMAL', ui: 'FARMSLOT_MINIMAL' };
  if (hasLocalService) return { runtime: null, ui: null };
  const isRemote = (raw?: string) =>
    Boolean(raw && URL.canParse(raw) && !isLoopbackHost(new URL(raw).hostname));
  const homeEnv: NodeJS.ProcessEnv = { ...env, FARMSLOT_HOME: home };
  const envUrl = resolveEnvGatewayUrl(env);
  let runtime: string | null =
    envUrl && isRemote(envUrl.url) ? `remote gateway via ${envUrl.name}` : null;
  if (!envUrl) {
    try {
      const { active, gateways } = loadProfiles(profilesPath(homeEnv));
      if (active && isRemote(gateways[active]?.url)) runtime = `remote gateway profile '${active}'`;
    } catch {
      // Corrupt gateways.json is reported as a failure by gatewaySection().
      runtime = null;
    }
  }
  const tlsHosted = resolveGatewayTls(DEFAULT_GATEWAY_PORT, DEFAULT_GATEWAY_PORT + 1, homeEnv)
    ? 'hosted Command Center via TLS'
    : null;
  return { runtime, ui: runtime ?? tlsHosted };
}

function buildCheck(
  name: string,
  hasSource: boolean,
  getState: () => BuildState,
  path: string,
  hint: string,
  skipMissingReason: string | null = null,
): DoctorCheck[] {
  if (!hasSource) return existsSync(path) ? [{ name, ok: true, detail: `${path} (packaged)` }] : [];
  const state = getState();
  if (state === 'current') return [{ name, ok: true, detail: `${path} (current)` }];
  if (state === 'missing' && skipMissingReason)
    return [{ name, ok: true, detail: `skipped (${skipMissingReason})` }];
  const detail = state === 'stale' ? `${path} is older than its sources` : `${path} not built`;
  return [{ name, ok: true, warn: true, detail, hint }];
}

/** Compiled ("prod") runtime and launchd gateway service health; skips missing builds in packaged/minimal/remote/hosted-TLS modes. */
export async function prodRuntimeSection(
  root: string,
  home: string,
  host: ServiceHost = systemServiceHost(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<DoctorSection> {
  const installedServices =
    host.platform === 'darwin'
      ? (['prod', 'dev'] as const)
          .map((instance) => ({ instance, service: new GatewayService(host, instance, home) }))
          .filter(({ service }) => existsSync(service.plist))
      : [];
  const skip = prodRuntimeSkipReasons(home, installedServices.length > 0, env);
  const distHint = `run: node ${join(root, 'scripts', 'build-dist-atomic.mjs')} ${root} ${PROD_RUNTIME_PACKAGES.join(' ')}`;
  const uiDir = join(root, 'apps', 'command-center', 'ui');
  const checks: DoctorCheck[] = [
    ...(['gateway', 'node'] as const).flatMap((s) =>
      buildCheck(
        `compiled ${s}`,
        existsSync(sourceEntryPath(root, s)) &&
          existsSync(join(root, 'services', s, 'package.json')),
        () => serviceBuildState(root, s),
        compiledEntryPath(root, s),
        distHint,
        skip.runtime,
      ),
    ),
    ...buildCheck(
      'Command Center UI',
      existsSync(join(uiDir, 'package.json')) && existsSync(join(uiDir, 'src')),
      () => uiBuildState(root),
      uiDistIndex(root),
      `run: yarn --cwd ${root} ${UI_BUILD_ARGS.join(' ')}`,
      skip.ui,
    ),
  ];
  if (!checks.length)
    checks.push({
      name: 'local source build',
      ok: true,
      detail: 'no local monorepo sources in this root (local source build skipped)',
    });
  if (host.platform !== 'darwin') return { title: 'Prod runtime', checks };
  for (const { instance, service } of installedServices) {
    const flag = instance === 'dev' ? ' --instance dev' : '';
    let status: ReturnType<GatewayService['status']>;
    try {
      status = service.status();
    } catch (error) {
      checks.push({
        name: `gateway service ${service.label}`,
        ok: true,
        warn: true,
        detail: `launchd probe unavailable: ${error instanceof Error ? error.message : String(error)}`,
        hint: `run from a macOS GUI session or check launchctl print gui/${host.uid}/${service.label}`,
      });
      continue;
    }
    const definition = service.definition();
    const why = definition ? await service.notServing(definition) : 'no readable definition';
    checks.push(
      why === null && definition
        ? {
            name: `gateway service ${status.label}`,
            ok: true,
            detail: `running pid ${status.pid} on ${definition.host}:${definition.port} from ${definition.root}`,
          }
        : {
            name: `gateway service ${status.label}`,
            ok: true,
            warn: true,
            detail: status.pid === null ? 'installed but not running' : String(why),
            hint: `run: farmslot gateway ${status.pid === null ? 'start' : 'logs'}${flag}`,
          },
    );
  }
  if (installedServices.length === 0)
    checks.push({
      name: 'gateway service',
      ok: true,
      detail: 'not installed (optional: farmslot gateway install)',
    });
  return { title: 'Prod runtime', checks };
}

function captureHelperSection(): DoctorSection {
  if (process.platform !== 'darwin') {
    return oneCheck('Capture', {
      name: 'capture-helper',
      ok: true,
      warn: true,
      detail: 'skipped (macOS-only evidence helper)',
    });
  }
  const { path: bin, source } = captureHelperPathInfo();
  if (bin === 'capture-helper' && !commandPath('capture-helper')) {
    return oneCheck('Capture', {
      name: 'capture-helper',
      ok: true,
      warn: true,
      detail: 'not found',
      hint: 'install: npm install -g @farmslot/capture-helper (or the Homebrew formula)',
    });
  }
  const result = spawnSync(bin, ['doctor', '--json'], { encoding: 'utf-8', timeout: 10_000 });
  return oneCheck('Capture', captureHelperResultCheck(bin, source, result));
}

/**
 * Format the capture-helper check from a `<bin> doctor --json` run. Env-override
 * provenance is surfaced on both success and failure — an env override is the
 * surprising resolution case, and a *failing* override is exactly when
 * "why is it using that binary?" needs to self-answer. PATH/npm resolution prints
 * plainly.
 */
export function captureHelperResultCheck(
  bin: string,
  source: CaptureHelperSource,
  result: Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>,
): DoctorCheck {
  const via = source.startsWith('env:') ? ` (via ${source.slice('env:'.length)})` : '';
  if (result.status === 0) {
    return { name: 'capture-helper', ok: true, detail: `${bin} doctor passed${via}` };
  }
  const failure = (
    result.stderr ||
    result.stdout ||
    result.error?.message ||
    'doctor failed'
  ).trim();
  return {
    name: 'capture-helper',
    ok: true,
    warn: true,
    detail: `${bin} doctor failed${via}: ${failure}`,
    hint: 'run: capture-helper doctor --json; grant Screen Recording permission if requested',
  };
}

/** Run git in `cwd`, returning trimmed stdout, or null on any non-zero exit. */
function gitOut(cwd: string, args: string[]): string | null {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) return null;
  return result.stdout.trim();
}

/**
 * Update freshness: is the clone behind origin's default branch? This is the
 * `farmslot update` signal (no semver stream — update = fetch + reset to origin).
 * Doctor does NOT fetch (kept fast and offline-safe); it compares against the
 * last-fetched remote-tracking ref. Behind is advice (WARN), never a failure —
 * the live Command Center banner does the network check.
 */
function updatesSection(ws: Workspace | null): DoctorSection {
  if (!ws) {
    return oneCheck('Updates', {
      name: 'up to date',
      ok: true,
      warn: true,
      detail: 'skipped (dev checkout mode)',
    });
  }
  const clone = ws.farmslotDir;
  if (gitOut(clone, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
    return oneCheck('Updates', {
      name: 'up to date',
      ok: true,
      warn: true,
      detail: 'farmslot clone is not a git checkout',
      hint: 're-run install.sh',
    });
  }
  const head = gitOut(clone, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const branch = head ? head.replace(/^origin\//, '') : 'main';
  const remoteRef = `origin/${branch}`;
  if (gitOut(clone, ['rev-parse', '--verify', '--quiet', remoteRef]) === null) {
    return oneCheck('Updates', {
      name: 'up to date',
      ok: true,
      warn: true,
      detail: `no ${remoteRef} tracking ref yet`,
      hint: 'run: farmslot update',
    });
  }
  const behindRaw = gitOut(clone, ['rev-list', '--count', `HEAD..${remoteRef}`]);
  const behind = behindRaw ? Number.parseInt(behindRaw, 10) || 0 : 0;
  return oneCheck('Updates', {
    name: 'up to date',
    ok: true,
    warn: behind > 0,
    detail:
      behind > 0
        ? `${behind} commit${behind === 1 ? '' : 's'} behind ${remoteRef} (as of last fetch)`
        : `up to date with ${remoteRef} (as of last fetch)`,
    hint: behind > 0 ? 'run: farmslot update' : undefined,
  });
}

function companionLanPairingCheck(listen: GatewayListenInfo): DoctorCheck {
  return {
    name: 'companion LAN pairing',
    ok: listen.remotePairingAllowed,
    warn: !listen.remotePairingAllowed,
    detail: listen.remotePairingAllowed
      ? `gateway listening on ${listen.host}:${listen.port}`
      : `gateway listening on ${listen.host}:${listen.port} — phones on the LAN cannot connect`,
    hint: listen.remotePairingAllowed
      ? undefined
      : 'Restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev with an activated credential store) or run farmslot up',
  };
}

/**
 * Gateway profile health (ADR-036). A down remote gateway or a not-yet-logged-in
 * profile is advice (WARN), not a broken local install; only an unreadable
 * profile store fails the report.
 */
async function gatewaySection(): Promise<DoctorSection> {
  let profiles;
  try {
    profiles = loadProfiles();
  } catch (err) {
    return {
      title: 'Gateways',
      checks: [
        {
          name: 'profile store',
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
          hint: `fix or remove ${profilesPath()}`,
        },
      ],
    };
  }
  const names = Object.keys(profiles.gateways);
  if (names.length === 0) {
    const checks: DoctorCheck[] = [
      {
        name: 'profiles',
        ok: true,
        detail: 'none configured (ad-hoc --url mode) — farmslot gateway add <name> <ws-url>',
      },
    ];
    const listen = await probeLocalGatewayListen();
    if (listen) checks.push(companionLanPairingCheck(listen));
    return { title: 'Gateways', checks };
  }
  const checks: DoctorCheck[] = await Promise.all(
    names.map(async (name): Promise<DoctorCheck> => {
      const profile = profiles.gateways[name];
      const probe = await probeGatewayAuth(profile.url, storedProfileCredential(name, profile));
      const label = profiles.active === name ? `${name} (active)` : name;
      switch (probe.state) {
        case 'authenticated':
          return {
            name: label,
            ok: true,
            detail: `authenticated (${probe.authMode}) ${profile.url}`,
          };
        case 'no-auth':
          return { name: label, ok: true, detail: `reachable, no auth required ${profile.url}` };
        case 'inactive':
          return {
            name: label,
            ok: true,
            warn: true,
            detail: `not signed in ${profile.url}`,
            hint: `run: farmslot login ${name}`,
          };
        case 'unreachable':
          return {
            name: label,
            ok: true,
            warn: true,
            detail: `unreachable ${profile.url}`,
            hint: 'check the gateway is running and the profile URL is correct',
          };
      }
    }),
  );
  const listen = await probeLocalGatewayListen();
  if (listen) checks.push(companionLanPairingCheck(listen));
  return { title: 'Gateways', checks };
}

export interface DoctorGhAccount {
  host: string;
  login: string;
  active: boolean;
  state: string;
}

export interface DoctorGhAuthProbe {
  available: boolean;
  accounts: DoctorGhAccount[];
  error?: string;
}

export interface GitHubAccountsDoctorOptions {
  env?: NodeJS.ProcessEnv;
  probeGhAuth?: () => DoctorGhAuthProbe;
}

function probeLocalGhAuthStatus(env: NodeJS.ProcessEnv = process.env): DoctorGhAuthProbe {
  if (!commandPath('gh')) {
    return { available: false, accounts: [], error: 'gh not found on PATH' };
  }
  const cleanEnv = { ...env };
  delete cleanEnv.GH_TOKEN;
  delete cleanEnv.GITHUB_TOKEN;
  delete cleanEnv.GH_ENTERPRISE_TOKEN;
  delete cleanEnv.GITHUB_ENTERPRISE_TOKEN;
  const result = spawnSync('gh', ['auth', 'status', '--json', 'hosts'], {
    encoding: 'utf-8',
    timeout: 5_000,
    env: cleanEnv,
  });
  if (result.status !== 0) {
    // Never echo gh output in case it includes credential details.
    return {
      available: true,
      accounts: [],
      error: 'gh auth status failed (verify local gh sign-in)',
    };
  }
  try {
    const parsed = JSON.parse(result.stdout) as { hosts?: Record<string, unknown> };
    if (!parsed?.hosts || typeof parsed.hosts !== 'object' || Array.isArray(parsed.hosts)) {
      return { available: true, accounts: [], error: 'unexpected gh auth status output' };
    }
    const accounts: DoctorGhAccount[] = [];
    for (const [host, entries] of Object.entries(parsed.hosts)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const record = entry as Record<string, unknown>;
        if (typeof record.login !== 'string' || !record.login.trim()) continue;
        accounts.push({
          host: host.toLowerCase(),
          login: record.login.trim().toLowerCase(),
          active: record.active === true,
          state: typeof record.state === 'string' ? record.state : '',
        });
      }
    }
    return { available: true, accounts };
  } catch {
    return { available: true, accounts: [], error: 'unreadable gh auth status JSON' };
  }
}

function scanProjectGitHubOwners(projectsDir: string): string[] {
  if (!existsSync(projectsDir)) return [];
  const owners = new Map<string, string>();
  let entries: string[];
  try {
    entries = readdirSync(projectsDir);
  } catch {
    return [];
  }
  for (const name of entries) {
    const projectFile = join(projectsDir, name, 'project.json');
    if (!existsSync(projectFile)) continue;
    try {
      const parsed = JSON.parse(readFileSync(projectFile, 'utf-8')) as {
        ci?: { repo?: unknown };
        repo_url?: unknown;
      };
      const repoRef =
        typeof parsed?.ci?.repo === 'string' && parsed.ci.repo.trim()
          ? parsed.ci.repo
          : typeof parsed?.repo_url === 'string'
            ? parsed.repo_url
            : undefined;
      const owner = extractGitHubOwnerFromRepo(repoRef);
      if (owner && !owners.has(owner.toLowerCase())) {
        owners.set(owner.toLowerCase(), owner);
      }
    } catch {
      // Malformed project.json is reported by pack readiness/config checks; skip here.
    }
  }
  return [...owners.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * Read-only diagnostic for node/user-local GitHub owner -> account routing vs local `gh` keyring
 * and configured project repository owners. Never reads or prints tokens.
 */
export function githubAccountsSection(
  projectsDir: string,
  options: GitHubAccountsDoctorOptions = {},
): DoctorSection {
  const env = options.env ?? process.env;
  const host = (env.GH_HOST?.trim() || 'github.com').toLowerCase();
  const checks: DoctorCheck[] = [];
  let routing;
  try {
    routing = readLocalGitHubAccountRouting({ env });
  } catch (err) {
    const filePath = githubAccountsRoutingPath(env);
    return {
      title: 'GitHub accounts',
      checks: [
        {
          name: 'owner-to-account mapping',
          ok: false,
          detail: err instanceof GitHubAccountRoutingError ? err.message : String(err),
          hint: `fix or remove ${filePath} (and check ${GITHUB_ACCOUNTS_BY_OWNER_ENV})`,
        },
      ],
    };
  }

  const projectOwners = scanProjectGitHubOwners(projectsDir);
  const probe = (options.probeGhAuth ?? (() => probeLocalGhAuthStatus(env)))();
  const verifiedAccounts = probe.accounts.filter(
    (account) => account.host === host && account.state === 'success',
  );
  const verifiedLogins = new Set(verifiedAccounts.map((account) => account.login.toLowerCase()));
  const activeAccount = verifiedAccounts.find((account) => account.active);

  if (routing.entries.length > 0) {
    const summary = routing.entries.map((entry) => `${entry.owner} -> ${entry.login}`).join(', ');
    const sources: string[] = [];
    if (routing.fileExists) sources.push(routing.filePath);
    if (routing.hasEnvOverride) sources.push(GITHUB_ACCOUNTS_BY_OWNER_ENV);
    checks.push({
      name: 'owner-to-account mapping',
      ok: true,
      detail: `${summary} (${sources.join(' + ')})`,
    });
  } else if (projectOwners.length > 1) {
    checks.push({
      name: 'owner-to-account mapping',
      ok: true,
      warn: true,
      detail: `not configured — projects span multiple GitHub owners (${projectOwners.join(', ')})`,
      hint: `create ${routing.filePath} mapping each owner to your local gh login (never hardcode usernames in shared project.json)`,
    });
  } else {
    checks.push({
      name: 'owner-to-account mapping',
      ok: true,
      detail: `not configured (using active gh account); optional: ${routing.filePath}`,
    });
  }

  if (!probe.available || probe.error || verifiedAccounts.length === 0) {
    checks.push({
      name: 'gh keyring',
      ok: true,
      warn: true,
      detail: probe.error ?? `no authenticated gh accounts for ${host}`,
      hint: `run: gh auth login --hostname ${host}`,
    });
  } else {
    const missingMapped = [
      ...new Set(
        routing.entries
          .map((entry) => entry.login)
          .filter((login) => !verifiedLogins.has(login.toLowerCase())),
      ),
    ];
    if (missingMapped.length > 0) {
      checks.push({
        name: 'gh keyring',
        ok: true,
        warn: true,
        detail: `mapped account(s) not authenticated in gh for ${host}: ${missingMapped.join(', ')} (active: ${activeAccount?.login ?? 'none'})`,
        hint: `run: gh auth login --hostname ${host} to sign in missing mapped account(s)`,
      });
    } else {
      const relevantOwners =
        projectOwners.length > 0
          ? projectOwners
          : routing.entries.filter((entry) => entry.owner !== '*').map((entry) => entry.owner);
      const disagreements: string[] = [];
      for (const owner of relevantOwners) {
        const mapped = routing.byOwner.get(owner.toLowerCase()) ?? routing.byOwner.get('*');
        if (mapped && (!activeAccount || activeAccount.login.toLowerCase() !== mapped)) {
          disagreements.push(`${owner} -> ${mapped}`);
        }
      }
      if (disagreements.length > 0) {
        checks.push({
          name: 'gh keyring',
          ok: true,
          warn: true,
          detail: `active gh user is ${activeAccount?.login ?? 'none'}, disagreeing with local mapping (${disagreements.join(', ')}) — gateway routes via --user, direct gh commands use active user`,
          hint: 'run: gh auth status (or gh auth switch --user <login> when running direct gh commands)',
        });
      } else {
        checks.push({
          name: 'gh keyring',
          ok: true,
          detail: `active gh user ${activeAccount?.login ?? verifiedAccounts[0].login} aligned (${verifiedAccounts.length} authenticated account${verifiedAccounts.length === 1 ? '' : 's'} on ${host})`,
        });
      }
    }
  }

  if (routing.entries.length > 0 && !routing.byOwner.has('*')) {
    const unmappedOwners = projectOwners.filter(
      (owner) => !routing.byOwner.has(owner.toLowerCase()),
    );
    if (unmappedOwners.length > 0) {
      checks.push({
        name: 'unmapped project owners',
        ok: true,
        warn: true,
        detail: `${unmappedOwners.join(', ')} will fall back to active gh user (${activeAccount?.login ?? 'none'})`,
        hint: `add owner entries (or a "*" default) to ${routing.filePath}`,
      });
    }
  }

  return { title: 'GitHub accounts', checks };
}

export async function runDoctor(
  ws: Workspace | null,
  options?: PackParityVisibilityOptions,
): Promise<DoctorReport> {
  const env = options?.env ?? process.env;
  const { section: workspace, state } = workspaceSection(ws);
  const gatewayPaths = currentFarmPaths('gateway', env, ws?.farmslotDir);
  const parity = await packParitySection(
    gatewayPaths.projects,
    gatewayPaths.configFiles.sources
      ? { configFile: gatewayPaths.configFiles.sources, stateRoot: gatewayPaths.state.sources }
      : undefined,
    gatewayPaths.pool,
  );
  const visibleParity = filterPackParitySection(parity.section, options);
  const readiness = await evaluateProjectsReadiness(
    ws?.projectsDir ?? gatewayPaths.projects,
    nodeRequiresProbe(),
  );
  const sections = [
    prereqSection(),
    runnerSection(),
    workspace,
    poolSection(ws, state),
    packSection(ws, state),
    ...(visibleParity ? [visibleParity] : []),
    readinessSection(readiness),
    githubAccountsSection(ws?.projectsDir ?? gatewayPaths.projects, { env }),
    cliSection(ws, state),
    await prodRuntimeSection(ws?.farmslotDir ?? repoRoot(), farmslotHome(env), undefined, env),
    captureHelperSection(),
    updatesSection(ws),
    await gatewaySection(),
    ...(await nodeFreshnessSections(env)),
  ];
  return {
    sections,
    ok: sections.every((s) => s.checks.every((c) => c.ok)),
    packParity: parity.reports,
    readiness,
  };
}
