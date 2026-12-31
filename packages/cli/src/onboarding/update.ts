// onboarding/update.ts — engine for `farmslot update`.
//
// Hard-updates the workspace farmslot clone (it is a tool, not a workspace),
// reinstalls dependencies, applies pool schema migrations, re-syncs registered
// packs whose content hash changed, then rebuilds the compiled gateway/node and
// the Command Center UI and restarts a running gateway service so the prod
// runtime never serves stale code. Ends with doctor (command side).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import {
  type GatewayInstance,
  GatewayService,
  sameRealPath,
  type ServiceHost,
  systemServiceHost,
} from '../gateway-service.js';
import { plistString } from '../plist-xml.js';

import {
  AddError,
  assertProjectOwnership,
  repairRegisteredProjectLinks,
  resolvePackSource,
  syncPackProjects,
} from './add.js';
import { refreshTaskCliSnapshot, updateHome } from './cli-snapshot.js';
import { applyMigrations, loadMigrations } from './migrations.js';
import { hashPackDir, projectName, validatePackDir } from './pack.js';
import { readPool, writePool } from './pool-config.js';
import {
  ONBOARDING_LOCK_FILE,
  readState,
  withWorkspaceLockAsync,
  type Workspace,
  workspacePoolDir,
  workspacePoolFile,
  writeState,
} from './workspace.js';

// Builds every workspace the CLI depends on, in dependency order. Yarn reads
// the list from the checkout's own manifests: this process still runs the
// pre-update code, so a hardcoded package name goes stale on renames. Not
// --parallel: several builds rebuild protocol's dist. install.sh runs the same
// command (update.test.ts holds the two together); it must also work on a
// pinned older checkout, so it is not a root script.
export const CLI_DEPENDENCY_BUILD_ARGS = [
  'workspaces',
  'foreach',
  '--recursive',
  '--from',
  '@farmslot/cli',
  '--topological',
  'run',
  'build',
] as const;

// The compiled ("prod") runtime: built atomically (scripts/build-dist-atomic.mjs) so a gateway
// running from dist/ never sees it missing mid-build, with every workspace package they import.
export const PROD_RUNTIME_PACKAGES = ['@farmslot/gateway', '@farmslot/node'] as const;
// The Command Center the gateway serves on its own port (apps/command-center/ui/dist), built in
// place. Only for a clone without scripts/build-ui-atomic.mjs, or before anything serves dist/.
export const UI_BUILD_ARGS = ['workspace', '@farmslot/command-center-ui', 'build'] as const;
/** A node LaunchAgent deploy-node.sh installs: the legacy labels and Layout 2's com.farmslot.node.<identity>. */
const NODE_SERVICE_PLIST = /^com\.farmslot\.node(\.[A-Za-z0-9_-]+)?\.plist$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const GATEWAY_INSTANCES: GatewayInstance[] = ['prod', 'dev'];

export interface UpdateProgress {
  step: (label: string, detail?: string) => void;
  info: (msg: string) => void;
  /** JSON mode: child process output goes to stderr so stdout stays pure JSON. */
  childOutputToStderr?: boolean;
}

function git(args: string[], cwd: string): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.error) {
    throw new AddError(`git failed to start in ${cwd}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new AddError(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr?.trim() ?? ''}`);
  }
  return result.stdout.trim();
}

/** Stash the installer clone's local edits before the hard update. The onboarding lock the
 *  update itself holds lives in the clone's pool dir: it is not a local change, and stashing
 *  it would delete a lock the update still owns. */
export function backupLocalChanges(clone: string, progress: Pick<UpdateProgress, 'info'>): void {
  const notOwnLock = ['--', '.', `:(exclude)pool/${ONBOARDING_LOCK_FILE}`];
  if (!git(['status', '--porcelain', ...notOwnLock], clone)) return;
  progress.info('clone has local changes: backing them up with git stash (recover: git stash pop)');
  git(
    ['stash', 'push', '--include-untracked', '-m', 'farmslot-update backup', ...notOwnLock],
    clone,
  );
}

function sh(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
  stdio: 'inherit' | [number, number, number] = 'inherit',
): void {
  const result = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio,
  });
  if (result.error) {
    throw new AddError(`${cmd} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new AddError(`${cmd} ${args.join(' ')} exited ${result.status} (cwd ${cwd})`);
  }
}

export interface ProdRuntimeResult {
  /** Service labels restarted (gateway) or redeployed (node) onto the rebuilt code. */
  restarted: string[];
  /** Services of this checkout left running the previous code, each with why and how to apply. */
  pending: string[];
}

function capture(cmd: string, args: string[], cwd: string, env: Record<string, string>): string {
  const result = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  if (result.error) throw new AddError(`${cmd} failed to start: ${result.error.message}`);
  if (result.status !== 0)
    throw new AddError(
      `${cmd} ${args.join(' ')} exited ${result.status} (cwd ${cwd}): ${result.stderr.trim()}`,
    );
  return result.stdout;
}

export interface UpdateResult extends ProdRuntimeResult {
  branch: string;
  commit: string;
  migrationsApplied: string[];
  packsSynced: string[];
}

export interface ProdRuntimeDeps {
  run: (cmd: string, args: string[], cwd: string, env?: Record<string, string>) => void;
  /** Run a command and return its stdout (deploy-node.sh --dry-run). */
  capture: (cmd: string, args: string[], cwd: string, env?: Record<string, string>) => string;
  host: ServiceHost;
  home: string;
  /** This machine's name, as deploy-node.sh takes it for a local deploy (`hostname -s`). */
  machine: string;
}

/**
 * Build the CLI's workspace dependencies. Uses `scripts/build-dist-atomic.mjs` when the updated
 * clone ships it so shared `dist/` outputs stay live for a running compiled gateway; falls back
 * to `yarn workspaces foreach` on older checkouts.
 */
function buildCliDependencies(clone: string, stdio: 'inherit' | [number, number, number]): void {
  const atomicBuilder = join(clone, 'scripts', 'build-dist-atomic.mjs');
  const cliManifestPath = join(clone, 'packages', 'cli', 'package.json');
  if (existsSync(atomicBuilder) && existsSync(cliManifestPath)) {
    const cliManifest = JSON.parse(readFileSync(cliManifestPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const buildable = new Set<string>();
    for (const group of ['packages', 'services']) {
      const groupDir = join(clone, group);
      if (!existsSync(groupDir)) continue;
      for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgPath = join(groupDir, entry.name, 'package.json');
        if (!existsSync(pkgPath)) continue;
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          scripts?: Record<string, string>;
        };
        if (pkg.name && pkg.scripts?.build) buildable.add(pkg.name);
      }
    }
    const targets = Object.keys(cliManifest.dependencies ?? {})
      .filter((dep) => buildable.has(dep))
      .sort();
    if (targets.length > 0) {
      sh('node', [atomicBuilder, clone, ...targets], clone, {}, stdio);
      return;
    }
  }
  sh('yarn', [...CLI_DEPENDENCY_BUILD_ARGS], clone, {}, stdio);
}

/**
 * Rebuild the compiled gateway/node and the Command Center UI from the updated clone, then put
 * this checkout's running services onto them. A gateway service is restarted (it recovers active
 * runs on boot) only when its installed definition runs this clone with this Farmslot home. A
 * node service runs a deployed copy, and redeploying it stops it while its slots may admit runs,
 * so update never runs that. For a node whose installed gateway URL is a loopback ws:// endpoint
 * of one of those gateways it reports the exact deploy-node.sh command, after deploy-node's own
 * dry run confirms that command writes back its label and URL; any other definition is reported
 * as unsupported. Nodes of other gateways are left alone.
 */
export async function refreshProdRuntime(
  clone: string,
  deps: ProdRuntimeDeps,
  progress: UpdateProgress,
): Promise<ProdRuntimeResult> {
  deps.run(
    'node',
    [join(clone, 'scripts', 'build-dist-atomic.mjs'), clone, ...PROD_RUNTIME_PACKAGES],
    clone,
  );
  const uiBuilder = join(clone, 'scripts', 'build-ui-atomic.mjs');
  if (existsSync(uiBuilder)) deps.run('node', [uiBuilder, clone], clone);
  else deps.run('yarn', [...UI_BUILD_ARGS], clone);
  progress.step('compiled gateway, node and Command Center UI rebuilt');

  const result: ProdRuntimeResult = { restarted: [], pending: [] };
  if (deps.host.platform !== 'darwin') return result;
  const servedPorts: number[] = [];
  for (const instance of GATEWAY_INSTANCES) {
    const service = new GatewayService(deps.host, instance, deps.home);
    const installed = service.definition();
    if (!installed || !service.loaded()) continue;
    if (!sameRealPath(installed.root, clone) || !sameRealPath(installed.home, deps.home)) {
      progress.info(
        `${service.label} runs ${installed.root} (home ${installed.home}); not part of this update`,
      );
      continue;
    }
    const restarted = await service.restartIf(
      (current) => sameRealPath(current.root, clone) && sameRealPath(current.home, deps.home),
    );
    if (!restarted) continue;
    const current = service.definition();
    const activePort = current?.port ?? installed.port;
    servedPorts.push(activePort);
    result.restarted.push(service.label);
    progress.step(`${service.label} restarted`, `:${activePort}`);
  }
  const agents = existsSync(deps.host.launchAgentsDir)
    ? readdirSync(deps.host.launchAgentsDir)
    : [];
  for (const file of agents.filter((name) => NODE_SERVICE_PLIST.test(name)).sort()) {
    const label = file.slice(0, -'.plist'.length);
    if (deps.host.launchctl(['print', `gui/${deps.host.uid}/${label}`]).status !== 0) continue;
    const note = (line: string) => {
      result.pending.push(`${label} ${line}`);
      progress.info(`${label} ${line}`);
    };
    const definition = readFileSync(join(deps.host.launchAgentsDir, file), 'utf8');
    const url = plistString(definition, 'GATEWAY_URL');
    const nodeHome = plistString(definition, 'FARMSLOT_HOME');
    const machine = plistString(definition, 'MACHINE_NAME');
    if (!url || !URL.canParse(url) || !nodeHome || !machine) {
      note('not redeployed: its definition has no GATEWAY_URL, FARMSLOT_HOME or MACHINE_NAME');
      continue;
    }
    const endpoint = new URL(url);
    const port = Number(endpoint.port);
    // Only an endpoint that is unambiguously this machine's gateway is ours to touch.
    if (!LOOPBACK_HOSTS.has(endpoint.hostname) || !servedPorts.includes(port)) {
      progress.info(`${label} dials ${url}, not a gateway this update restarted`);
      continue;
    }
    if (machine !== deps.machine) {
      note(`not redeployed: it runs as ${machine}, not this machine (${deps.machine})`);
      continue;
    }
    const args = [
      join(clone, 'scripts', 'deploy-node.sh'),
      machine,
      endpoint.hostname,
      '--home',
      nodeHome,
    ];
    const env = { GATEWAY_PORT: String(port) };
    const dry = deps.capture('bash', [...args, '--dry-run'], clone, env);
    const wouldDial = /\sgateway=(\S+)/.exec(dry)?.[1];
    const wouldLabel = /^PLIST_NAME='([^']*)'$/m.exec(dry)?.[1];
    if (wouldDial !== url || wouldLabel !== label) {
      note(
        `not redeployed: deploy-node.sh would write ${wouldLabel ?? 'an unknown label'} dialing ${wouldDial ?? 'an unknown URL'}, not its installed ${label} dialing ${url}`,
      );
      continue;
    }
    const command = [
      `GATEWAY_PORT=${port} bash ${shSingleQuote(join(clone, 'scripts', 'deploy-node.sh'))}`,
      ...[machine, endpoint.hostname].map(shSingleQuote),
      '--home',
      shSingleQuote(nodeHome),
    ].join(' ');
    // Redeploying stops the node, and a slot of its machine can admit a run at any moment
    // until then; nothing here can hold admission across deploy-node.sh, so the operator applies it.
    note(`redeploy deferred: run it when ${machine} has no runs: ${command}`);
  }
  return result;
}

export function farmslotUpdate(
  ws: Workspace,
  progress: UpdateProgress,
  host: ServiceHost = systemServiceHost(),
): Promise<UpdateResult> {
  // Update rewrites state.json and the pool, like `project add` and `init`.
  return withWorkspaceLockAsync(ws, () => updateLocked(ws, progress, host));
}

async function updateLocked(
  ws: Workspace,
  progress: UpdateProgress,
  host: ServiceHost,
): Promise<UpdateResult> {
  const state = readState(ws);
  if (!state) {
    throw new AddError(`workspace state not found at ${ws.statePath} — run install.sh first`);
  }
  const clone = ws.farmslotDir;
  const home = updateHome(state.home_dir);

  const stdio: 'inherit' | [number, number, number] = progress.childOutputToStderr
    ? [0, 2, 2]
    : 'inherit';

  let branch: string;
  let commit: string;
  if (ws.homeBacked) {
    // A FARMSLOT_HOME workspace runs from the operator's own checkout: resetting it to origin
    // would drop local commits and edits, so its Git history and dependencies stay theirs.
    progress.info(
      `checkout ${clone} not updated: it is your own checkout, not an installer clone — update it with git`,
    );
    branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], clone);
    commit = git(['rev-parse', '--short', 'HEAD'], clone);
  } else {
    // 1. Hard-update the clone. Back up local edits — the clone is a tool, not a workspace.
    backupLocalChanges(clone, progress);
    git(['fetch', 'origin', '--quiet'], clone);
    if (state.source.mode === 'local') {
      branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], state.source.path);
      if (branch === 'HEAD') {
        throw new AddError(
          `source checkout ${state.source.path} is on a detached HEAD — check out a branch there, then re-run farmslot update`,
        );
      }
    } else {
      // Track the remote's current default branch, not a hardcoded name.
      git(['remote', 'set-head', 'origin', '--auto'], clone);
      branch = git(['rev-parse', '--abbrev-ref', 'origin/HEAD'], clone).replace(/^origin\//, '');
    }
    const hasBranch =
      spawnSync('git', ['rev-parse', '--verify', branch], { cwd: clone }).status === 0;
    git(
      hasBranch
        ? ['checkout', '--quiet', branch]
        : ['checkout', '--quiet', '-b', branch, `origin/${branch}`],
      clone,
    );
    git(['reset', '--hard', '--quiet', `origin/${branch}`], clone);
    commit = git(['rev-parse', '--short', 'HEAD'], clone);
    progress.step('farmslot clone updated', `${branch} @ ${commit}`);

    // 2. Reinstall dependencies + rebuild the CLI's workspace deps atomically when available
    //    so a running compiled gateway never sees shared dist/ (e.g. @farmslot/run-bundle) missing.
    sh('yarn', ['install'], clone, {}, stdio);
    buildCliDependencies(clone, stdio);
    progress.step('dependencies installed and CLI workspace dependencies built');

    refreshTaskCliSnapshot(clone, home, stdio, progress);
  }

  // 3. Pool schema migrations (versioned, preserve user edits).
  const steps = await loadMigrations(join(clone, 'migrations', 'pool'));
  const poolPath = workspacePoolFile(ws, state);
  const pool = readPool(poolPath);
  const previousMetroPorts = new Map(
    pool.slots.map((slot) => [slot.id, slot.resources?.['dev-server']?.metro_port]),
  );
  const { pool: migrated, applied } = applyMigrations(pool, steps);
  if (applied.length > 0) {
    writePool(poolPath, migrated);
    for (const slot of migrated.slots) {
      const metroPort = slot.resources?.['dev-server']?.metro_port;
      if (metroPort !== undefined && metroPort !== previousMetroPorts.get(slot.id)) {
        progress.info(`slot ${slot.id} → resources.dev-server.metro_port ${metroPort}`);
      }
    }
    // Persist the migration record immediately — a pack-sync failure later
    // must not leave a migrated pool with no bookkeeping.
    state.pool_migrations = {
      applied: [...new Set([...state.pool_migrations.applied, ...applied])],
    };
    writeState(ws, state);
    progress.step(`pool migrated to schema v${migrated.schema_version}`, applied.join(', '));
  } else {
    progress.info(`pool already at schema v${pool.schema_version ?? 0} — no migrations pending`);
  }

  // 4. Re-sync packs whose content changed.
  const packsSynced: string[] = [];
  const packs = { ...state.packs };
  for (const [name, packState] of Object.entries(packs)) {
    const packDir = resolvePackSource(packState.source, ws, stdio);
    const { pack, errors } = validatePackDir(packDir, workspacePoolDir(ws, state));
    if (!pack) throw new AddError(`pack ${name} is invalid:\n  - ${errors.join('\n  - ')}`);
    const hash = hashPackDir(packDir);
    if (hash === packState.hash) {
      for (const proj of pack.projects) {
        const repaired = repairRegisteredProjectLinks(proj, packDir, ws, state, name);
        if (repaired)
          progress.info(`restored ${repaired} relative pack link(s) in ${projectName(proj)}`);
      }
      progress.info(`pack ${name} unchanged`);
      continue;
    }
    if (pack.hooks?.sync) {
      sh(
        'bash',
        ['-c', pack.hooks.sync],
        packDir,
        {
          FARMSLOT_WORKSPACE: ws.root,
          FARMSLOT_DIR: ws.farmslotDir,
          FARMSLOT_REPOS_DIR: ws.reposDir,
        },
        stdio,
      );
    }
    // Ownership is authoritative against the PRE-claim state: a project newly
    // added to the pack must not silently adopt another pack's dir or destroy
    // a pre-existing unowned one.
    for (const proj of pack.projects) {
      const projName = projectName(proj);
      assertProjectOwnership(projName, name, { ...state, packs }, join(ws.projectsDir, projName));
    }
    // Claim ownership of any newly added project dirs BEFORE copying them, and
    // keep the old hash until the sync succeeds — a failed sync retries on the
    // next update, and the follow-up `project add` never sees unowned dirs.
    packs[name] = {
      ...packState,
      projects: [...new Set([...packState.projects, ...pack.projects.map(projectName)])],
    };
    writeState(ws, { ...state, packs });
    // Apply content changes now — stamping the hash without re-copying would
    // strand them (the next add would see noop). Structural changes (new
    // slots/repos) escalate to repair on the next project add.
    syncPackProjects(
      pack,
      packDir,
      ws,
      { ...state, packs },
      {
        step: (s) => progress.step(s.label, s.detail),
        info: progress.info,
        childOutputToStderr: progress.childOutputToStderr,
      },
    );
    // A partial install marks the pack hash empty so the follow-up `project add`
    // repairs the half-built slots. `update` only refreshes pack content — it
    // can't complete a slot build — so it must preserve that empty marker rather
    // than stamp the real hash (which would make the next add a no-op and strand
    // the half-built slot).
    packs[name] = { ...packs[name], hash: packState.hash === '' ? '' : hash };
    packsSynced.push(name);
    progress.step(
      `pack ${name} re-synced (project defs re-registered)`,
      `slot/repo additions need: farmslot project add ${packState.source}`,
    );
  }

  writeState(ws, {
    ...state,
    packs,
    // Dedup: a downgraded-then-remigrated pool must not accumulate duplicates.
    pool_migrations: { applied: [...new Set([...state.pool_migrations.applied, ...applied])] },
  });

  // 5. Rebuild the prod runtime and restart a running gateway service onto it.
  const runtime = await refreshProdRuntime(
    clone,
    {
      run: (cmd, args, cwd, env = {}) => sh(cmd, args, cwd, env, stdio),
      capture: (cmd, args, cwd, env = {}) => capture(cmd, args, cwd, env),
      host,
      home,
      machine: hostname().split('.')[0],
    },
    progress,
  );

  return { branch, commit, migrationsApplied: applied, packsSynced, ...runtime };
}
