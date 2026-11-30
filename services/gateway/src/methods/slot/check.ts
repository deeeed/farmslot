import { createHash } from 'node:crypto';
import { type BigIntStats, existsSync } from 'node:fs';
import { readFile, readlink, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_BRANCH,
  isValidDomainName,
  type SlotCheckParams,
  type SlotCheckResult,
} from '@farmslot/protocol';
import {
  fixtureDestinations,
  fixtureOverrideFor,
  fixtureOverrideMissingMessage,
  isMissingProjectConfigError,
  type ResolvedFixtureOverride,
  unmatchedFixtureOverrides,
} from '@farmslot/slot-config';

import { assertCleanupCurrent } from '../../core/cleanup-scope.js';
import {
  execOnSlot,
  type ExecResult,
  expandHook,
  expandPlatformField,
  expandTemplate,
  farmslotRoot,
  getProjectField,
  isLocal,
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  type RawProjectJson,
  renderFixtureTemplate,
  type SlotVars,
  withMachineEnv,
  withProjectMachineEnv,
} from '../../core/index.js';
import { resolveTmuxSession, shellQuote, tmuxShellSnippet } from '../../core/tmux.js';
import { isOptionalFixtureAbsence } from '../../fleet/fixture-absence.js';
import { loadFleetStatus } from '../../fleet/state.js';
import { slotFilesReadInProcess } from '../../host-services/slot-files.js';
import { fixtureCheckVars } from '../../node-support/ensure.js';
import {
  resolveClaudeBinary,
  resolveCodexBinary,
  wrapWorkerShellCommand,
} from '../../runners/launch-command.js';
import { normalizeRunner } from '../../runners/registry.js';
import { withSlotSources } from '../../sources/runtime.js';

import { ignoreFixtureMatches, skillsFixtureMatches } from './fixture-content.js';
import { checkCommitSigning, loadGitIdentity } from './git-identity.js';
import { checkProjectPrerequisites } from './prerequisites.js';
import { applySelectedApp, type CheckStep, type EventEmitter } from './shared.js';
import { probeDefaultBranch } from './slot-tracking.js';

function emitStep(emit: EventEmitter, step: CheckStep): void {
  emit('slot.check.step', step);
}

// ─── slotCheck — native TS port of check-slot.sh ───

export async function slotCheck(
  params: SlotCheckParams,
  emit: EventEmitter,
): Promise<SlotCheckResult> {
  if (params.force !== true) {
    const fleet = await loadFleetStatus(false, true);
    const slot = fleet.slots.find((slot) => slot.slot === params.slotId);
    const runId = slot?.currentRunId ?? slot?.cleanupRunId ?? slot?.handoffRunId;
    if (runId)
      throw new Error(
        `Slot ${params.slotId} is owned by run ${runId}; use --force for slot check.`,
      );
  }
  return withSlotSources(params.slotId, () => slotCheckWithSources(params, emit));
}

async function slotCheckWithSources(
  params: SlotCheckParams,
  emit: EventEmitter,
): Promise<SlotCheckResult> {
  const slotVars = await loadSlotVars(params.slotId);
  await applySelectedApp(slotVars);

  let projectVars: ProjectVars | undefined;
  let projectJson: RawProjectJson = {};
  try {
    projectVars = await loadProjectVars(slotVars.projectName);
    projectJson = projectVars.projectJson;
  } catch (error) {
    if (!isMissingProjectConfigError(error)) throw error;
  }

  const devServerName = getProjectField(projectJson, 'health.dev_server_name') || 'DevServer';
  const readyIndicator = getProjectField(projectJson, 'health.ready_indicator');
  const devServerLog = getProjectField(projectJson, 'health.dev_server_log');
  const parseHealthCmd = getProjectField(projectJson, 'health.parse_health');

  const checks: CheckStep[] = [];
  let aborted = false;

  // Emit slot info
  emit('slot.check.info', {
    slotId: params.slotId,
    machine: slotVars.machine,
    platform: slotVars.platform,
    host: slotVars.sshTarget,
    repo: slotVars.remoteRepo,
    project: slotVars.projectName,
    session: slotVars.session,
    port: slotVars.resourceVars.port ?? '',
  });

  // ── 1. SSH / connectivity ──
  const sshStep = await checkSSH(slotVars);
  checks.push(sshStep);
  emitStep(emit, sshStep);
  if (sshStep.status === 'fail') {
    aborted = true;
  }

  if (!aborted) {
    // ── 2. Repo exists ──
    const repoStep = await checkRepo(slotVars);
    checks.push(repoStep);
    emitStep(emit, repoStep);
    if (repoStep.status === 'pass') {
      let prerequisites: CheckStep | null;
      try {
        prerequisites = await checkProjectPrerequisites(slotVars, projectJson, projectVars);
      } catch (err) {
        prerequisites = { name: 'prerequisites', status: 'fail', detail: (err as Error).message };
      }
      if (prerequisites) {
        checks.push(prerequisites);
        emitStep(emit, prerequisites);
      }
      const branchStep = await checkDefaultBranch(
        slotVars,
        getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH,
      );
      checks.push(branchStep);
      emitStep(emit, branchStep);
      let signingStep: CheckStep;
      try {
        signingStep = await checkCommitSigning(
          slotVars,
          loadGitIdentity(undefined, slotVars.projectName),
        );
      } catch (err) {
        signingStep = { name: 'git.signing', status: 'fail', detail: (err as Error).message };
      }
      checks.push(signingStep);
      emitStep(emit, signingStep);
      // Streams each probe as it completes; pushed here without re-emitting.
      checks.push(
        ...(await checkRunnerLaunch(slotVars, projectJson, projectVars, {
          onProgress: (step) => emitStep(emit, step),
        })),
      );
    }

    // ── 3. Fixtures ──
    const fixtureSteps = await checkFixtureSteps(slotVars, projectVars, projectJson);
    for (const step of fixtureSteps) {
      checks.push(step);
      emitStep(emit, step);
    }

    // ── 4. Device ──
    const deviceStep = await checkDevice(slotVars, projectJson, projectVars);
    checks.push(deviceStep);
    emitStep(emit, deviceStep);

    // ── 5. Dev server ──
    const devSteps = await checkDevServer(
      slotVars,
      projectJson,
      projectVars,
      devServerName,
      devServerLog,
    );
    for (const step of devSteps) {
      checks.push(step);
      emitStep(emit, step);
    }

    // ── 6. Health / CDP ──
    const healthStep = await checkHealth(
      slotVars,
      projectJson,
      projectVars,
      readyIndicator,
      parseHealthCmd,
      { onProgress: (step) => emitStep(emit, step) },
    );
    if (healthStep) {
      checks.push(healthStep);
      emitStep(emit, healthStep);
    }

    // ── 7. Cleanup stale files ──
    const cleanStep = await checkCleanup(slotVars);
    checks.push(cleanStep);
    emitStep(emit, cleanStep);

    // ── 8. tmux session ──
    const tmuxStep = await checkTmux(slotVars);
    checks.push(tmuxStep);
    emitStep(emit, tmuxStep);
  }

  // Build slot status from fleet (for the return)
  const fleet = await loadFleetStatus();
  const slotStatus = fleet.slots.find((s) => s.slot === params.slotId);

  const failures = checks.filter((c) => c.status === 'fail');
  const warnings = checks.filter((c) => c.status === 'warn');
  const ready = failures.length === 0 && warnings.length === 0;

  emit('slot.check.done', {
    slotId: params.slotId,
    ready,
    failures: failures.length,
    warnings: warnings.length,
  });

  return {
    slot: slotStatus ?? {
      slot: params.slotId,
      machine: slotVars.machine,
      platform: slotVars.platform,
      project: slotVars.projectName,
      health: { ssh: '-', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
      branch: '-',
      agent: 'idle',
      enabled: slotVars.slotEnabled,
      dispatchable: false,
      lifecycle: slotVars.slotMode === 'disabled' ? 'disabled' : 'ready',
      phase: null,
      warm: false,
      taskId: null,
      taskFile: null,
      dispatchedAt: null,
      completedAt: null,
      runner: null,
      model: null,
      deviceName: null,
      taskPhase: null,
      taskStepProgress: null,
    },
    checks: checks.map((c) => {
      const status = c.status === 'warn' ? 'fail' : c.status === 'skip' ? 'pass' : c.status;
      return { name: c.name, status, detail: c.detail };
    }),
  };
}

// ─── Individual check functions ───

async function checkSSH(vars: SlotVars): Promise<CheckStep> {
  if (isLocal(vars.host, vars.machine)) {
    return { name: 'ssh', status: 'pass', detail: `LOCAL (${vars.machine})` };
  }
  try {
    const result = await execOnSlot(vars, 'echo ok');
    if (result.exitCode === 0 && result.stdout.trim() === 'ok') {
      return { name: 'ssh', status: 'pass', detail: `SSH to ${vars.sshTarget}` };
    }
    return { name: 'ssh', status: 'fail', detail: `Cannot SSH to ${vars.sshTarget}` };
  } catch (err) {
    return {
      name: 'ssh',
      status: 'fail',
      detail: `Cannot SSH to ${vars.sshTarget}: ${(err as Error).message}`,
    };
  }
}

async function checkRepo(vars: SlotVars): Promise<CheckStep> {
  try {
    // Linked clones use a .git directory; git worktrees use a .git file.
    const result = await execOnSlot(vars, `test -e ${shellQuote(`${vars.remoteRepo}/.git`)}`);
    if (result.exitCode === 0) {
      return { name: 'repo', status: 'pass', detail: `Repo exists at ${vars.remoteRepo}` };
    }
    return { name: 'repo', status: 'fail', detail: `Repo not found at ${vars.remoteRepo}` };
  } catch {
    return { name: 'repo', status: 'fail', detail: `Repo not found at ${vars.remoteRepo}` };
  }
}

export async function checkDefaultBranch(
  vars: SlotVars,
  defaultBranch: string,
): Promise<CheckStep> {
  const name = 'repo.default-branch';
  const probe = await probeDefaultBranch(vars, defaultBranch);
  if (!probe.readable) {
    return {
      name,
      status: 'warn',
      detail: `No verdict: git could not read the repo (${probe.error})`,
    };
  }
  if (probe.blocker) return { name, status: 'fail', detail: probe.blocker };
  return { name, status: 'pass', detail: `Default branch ${defaultBranch} is fetched` };
}

/**
 * Runner binaries a dispatch on this slot can launch: claude (the dispatch
 * fallback) and codex when the pool gives it a path or a project flow
 * defaults to it.
 */
export function slotRunnerBinaries(
  vars: SlotVars,
  projectJson: RawProjectJson,
): { runner: string; binary: string }[] {
  const runners = [{ runner: 'claude', binary: resolveClaudeBinary(vars.claudePath) }];
  const defaults = Object.values(projectJson.defaults ?? {}).map((d) => normalizeRunner(d.runner));
  if (vars.codexPath || defaults.includes('codex')) {
    runners.push({ runner: 'codex', binary: resolveCodexBinary(vars.codexPath) });
  }
  return runners;
}

const PINNED_VERSION_MISSING_RE = /No preinstalled version|is not installed|No version is set/i;
const TOOL_VERSIONS_PIN = '.tool-versions pins ';

/**
 * Resolve node and the runner binaries in the slot repo with the env a worker
 * launch gets (project command_env, worker PATH prefix, machine env, repo cwd),
 * so a version manager pin the host cannot satisfy (asdf `.tool-versions`)
 * fails here instead of at dispatch. Probes run in parallel; each result and a
 * heartbeat while any is pending go to `onProgress`, so streaming clients see
 * activity when a remote node is slow to answer.
 */
export async function checkRunnerLaunch(
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars?: ProjectVars,
  progress: HealthProgressOptions = {},
): Promise<CheckStep[]> {
  const onProgress = progress.onProgress ?? (() => {});
  const inWorkerShell = (command: string) =>
    wrapWorkerShellCommand(withMachineEnv(command, vars), { projectJson, vars, projectVars });
  // A bad project command_env fails every probe the same way: report it once.
  try {
    inWorkerShell('true');
  } catch (err) {
    const step: CheckStep = {
      name: 'runner',
      status: 'fail',
      detail: `Worker env cannot be built: ${(err as Error).message}`,
    };
    onProgress(step);
    return [step];
  }

  const probes = [
    { name: 'runner.node', binary: 'node' },
    ...slotRunnerBinaries(vars, projectJson).map(({ runner, binary }) => ({
      name: `runner.${runner}`,
      binary,
    })),
  ];
  const pending = new Set(probes.map((probe) => probe.name));
  return withHeartbeat(
    progress,
    'runner',
    () => `Still probing ${[...pending].join(', ')}`,
    () =>
      Promise.all(
        probes.map(async ({ name, binary }) => {
          const step = await probeBinary(vars, name, binary, inWorkerShell);
          pending.delete(name);
          onProgress(step);
          return step;
        }),
      ),
  );
}

async function probeBinary(
  vars: SlotVars,
  name: string,
  binary: string,
  inWorkerShell: (command: string) => string,
): Promise<CheckStep> {
  let result: Awaited<ReturnType<typeof execOnSlot>>;
  try {
    // On failure, name the Node version the repo pins: asdf's own message does not.
    const command = `cd ${shellQuote(vars.remoteRepo)} && { ${binary} --version 2>&1 || { rc=$?; sed -n 's/^nodejs[[:space:]][[:space:]]*/${TOOL_VERSIONS_PIN}nodejs /p' .tool-versions 2>/dev/null; exit $rc; }; }`;
    result = await execOnSlot(vars, inWorkerShell(command), { timeout: 30_000 });
  } catch (err) {
    return { name, status: 'fail', detail: `${binary} check failed: ${(err as Error).message}` };
  }
  const lines = `${result.stdout}\n${result.stderr}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const output = lines.filter((line) => !line.startsWith(TOOL_VERSIONS_PIN));
  if (result.exitCode === 0) {
    return { name, status: 'pass', detail: `${binary} ${output[0] ?? ''}`.trim() };
  }
  // The pin explains only a version-manager refusal, not an unrelated failure.
  const pinMissing = PINNED_VERSION_MISSING_RE.test(output.join('\n'));
  const pin = pinMissing ? lines.find((line) => line.startsWith(TOOL_VERSIONS_PIN)) : undefined;
  const pinned = pin
    ? ` ${pin.slice(TOOL_VERSIONS_PIN.length)}`
    : ' the toolchain version the repo pins';
  const fix = pinMissing
    ? `install${pinned} on ${vars.machine} (e.g. \`asdf install\` in ${vars.remoteRepo})`
    : result.exitCode === 127
      ? binary === 'node'
        ? `install node on ${vars.machine} or add its directory to the pool \`env.PATH\``
        : `install ${binary} on ${vars.machine} or set its path in the pool config`
      : `run \`${binary} --version\` in ${vars.remoteRepo} on ${vars.machine}`;
  // The cause leads: asdf follows it with every installed version.
  const head = output.slice(0, 2).join(' | ');
  return {
    name,
    status: 'fail',
    detail: `${binary} cannot start in ${vars.remoteRepo} (exit ${result.exitCode})${head ? `: ${head}` : ''}${pin ? `; ${pin}` : ''}. Fix: ${fix}`,
  };
}

type FixtureTemplate = NonNullable<NonNullable<RawProjectJson['fixtures']>['templates']>[number];

/** A template the fixture check hashes: one with a pack source or a slot override. */
interface CheckedFixture {
  tpl: FixtureTemplate;
  dst: string;
  override?: ResolvedFixtureOverride;
}

function isInvalidFixtureOverride(error: unknown): error is Error {
  return error instanceof Error && 'code' in error && error.code === 'INVALID_FIXTURE_OVERRIDE';
}

/** What sync-fixtures.sh last did to a slot's fixtures: `applied` once every copy landed. */
interface FixtureSyncRecord {
  state: 'applying' | 'applied';
  /** The sync's `--domain`; null when it ran without one (the slot default). */
  domain: string | null;
  /** Unique token written per sync invocation so overlapping same-domain syncs are detected. */
  generation?: string;
}

/** sync-fixtures.sh writes the record under `<slot>.json` and holds `<slot>.lock` while it runs. */
export function fixtureSyncPaths(slotId: string): { record: string; lock: string } {
  const dir = path.join(farmslotRoot(), '.farm-cache', 'fixture-sync');
  return { record: path.join(dir, `${slotId}.json`), lock: path.join(dir, `${slotId}.lock`) };
}

function isFixtureSyncRecord(value: unknown): value is FixtureSyncRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { state, domain, generation } = value as Record<string, unknown>;
  return (
    (state === 'applying' || state === 'applied') &&
    (domain === null || (typeof domain === 'string' && isValidDomainName(domain))) &&
    (generation === undefined || (typeof generation === 'string' && generation.length > 0))
  );
}

/** The record, or the step that reports why it can't be trusted. No record: never synced here. */
async function readFixtureSyncRecord(
  slotId: string,
): Promise<{ record?: FixtureSyncRecord; step?: CheckStep; snapshot: string | null }> {
  const { record: file, lock } = fixtureSyncPaths(slotId);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    // A slot not synced on this gateway host since the record existed has none.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { snapshot: null };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // A corrupt record is this slot's problem: report it and judge the slot default.
    if (!(error instanceof SyntaxError)) throw error;
    parsed = undefined;
  }
  if (!isFixtureSyncRecord(parsed)) {
    return {
      snapshot: text,
      step: {
        name: 'fixture:sync-record',
        status: 'fail',
        detail: `Unreadable fixture sync record ${file}; checked for the slot's default domain. Next: farmslot slot fixtures ${slotId}`,
      },
    };
  }
  if (parsed.state === 'applied') return { record: parsed, snapshot: text };
  const running = await syncHolderAlive(lock);
  return {
    record: parsed,
    snapshot: text,
    step: {
      name: 'fixture:sync-record',
      status: 'warn',
      detail: running
        ? `A fixture sync of ${slotId} is running now; installed fixtures are changing.`
        : `The last fixture sync of ${slotId} stopped before every fixture was installed; they may be partial. Next: farmslot slot fixtures ${slotId}`,
    },
  };
}

/** Whether the pid the sync lock names is a live process (the lock is a symlink to it). */
async function syncHolderAlive(lock: string): Promise<boolean> {
  let holder: string;
  try {
    holder = await readlink(lock);
  } catch (error) {
    // No lock: no sync holds it.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    process.kill(Number(holder), 0);
    return true;
  } catch (error) {
    // ESRCH: the holder is gone. EPERM means it exists under another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function checkFixtureSteps(
  vars: SlotVars,
  projectVars: ProjectVars | undefined,
  projectJson: RawProjectJson,
  timeoutMs?: number,
  options?: { beforeRemoteHash?: () => Promise<void> | void },
): Promise<CheckStep[]> {
  const steps: CheckStep[] = [];
  // A slot override on a pack without fixtures still has to fail as unmatched, as sync does.
  const hasOverrides = Object.keys(vars.fixtureOverrides ?? {}).length > 0;
  if (!projectVars || (!projectJson.fixtures && !hasOverrides)) {
    steps.push({ name: 'fixtures', status: 'skip', detail: 'No fixtures configured' });
    return steps;
  }

  const templates = projectJson.fixtures?.templates ?? [];
  const directories = projectJson.fixtures?.directories ?? [];
  let mismatches = 0;
  // Judge the fixtures in the context sync installed them in. Its --domain reaches the plan as
  // an extra binding, which wins over project vars and resources, so check passes it the same way.
  const sync = await readFixtureSyncRecord(vars.slotId);
  if (sync.step) {
    steps.push(sync.step);
    mismatches++;
  }
  const syncedDomain = sync.record?.domain ?? undefined;
  const syncBindings: Record<string, string> = syncedDomain ? { domain: syncedDomain } : {};
  const extraVars = { ...(await fixtureCheckVars(vars, projectVars, timeoutMs)), ...syncBindings };
  // Resolved with the destinations and lookup fixture sync uses, so an overridden slot hashes
  // against its own file at the installed path and never reads as drifted from the pack default.
  const destinations = fixtureDestinations(templates, vars, projectVars, extraVars);
  const checked: CheckedFixture[] = [];
  for (const { entry: tpl, raw, expanded } of destinations) {
    let override: ResolvedFixtureOverride | undefined;
    try {
      override = await fixtureOverrideFor(vars, raw, expanded, projectVars.projectFixturesDir);
    } catch (error) {
      // An override that resolves outside the pack is this slot's config error. It fails this
      // fixture, as a missing override does, so it cannot abort the fleet check of every slot.
      if (!isInvalidFixtureOverride(error)) throw error;
      steps.push({ name: `fixture:${expanded}`, status: 'fail', detail: error.message });
      mismatches++;
      continue;
    }
    if (tpl.src || override) checked.push({ tpl, dst: expanded, override });
  }
  const unmatched = unmatchedFixtureOverrides(vars, destinations);
  // Drift and unmatched keys on a domain-dependent path say which domain judged them.
  const domainContext = (paths: string) =>
    /\{\{domain\}\}/iu.test(paths)
      ? syncedDomain
        ? ` (checked for domain ${syncedDomain}, the domain of the last fixture sync)`
        : ` (checked for ${vars.domain ? `domain ${vars.domain}` : 'no domain'}, the slot's default; no other sync domain is recorded)`
      : '';
  if (unmatched.length > 0) {
    steps.push({
      name: 'fixture:overrides',
      status: 'fail',
      detail: `Slot ${vars.slotId} fixture_overrides name no fixture destination: ${unmatched.join(', ')}${domainContext(templates.map((tpl) => tpl.dst).join('\n'))}`,
    });
    mismatches++;
  }
  // One remote command for every hash and directory test this check needs: per-item calls cost a
  // process (an ssh for remote slots) each, and macOS pays two per file (md5sum, then md5).
  await options?.beforeRemoteHash?.();
  const facts = await remoteFixtureFacts(
    vars,
    [
      ...checked.map(({ dst }) => `${vars.remoteRepo}/${dst}`),
      ...directories.flatMap((dir) =>
        dir.sentinel
          ? [
              `${vars.remoteRepo}/${expandTemplate(dir.dst, vars, projectVars, extraVars)}/${dir.sentinel}`,
            ]
          : [],
      ),
    ],
    directories.map(
      (dir) => `${vars.remoteRepo}/${expandTemplate(dir.dst, vars, projectVars, extraVars)}`,
    ),
    timeoutMs,
  );
  const remoteMd5 = (remotePath: string) =>
    facts ? (facts.md5.get(remotePath) ?? null) : getRemoteMd5(vars, remotePath, timeoutMs);

  // Check templates (compose entries without src are checked only when overridden)
  for (const { tpl, dst, override } of checked) {
    if (override && !override.exists) {
      steps.push({
        name: `fixture:${dst}`,
        status: 'fail',
        detail: fixtureOverrideMissingMessage(vars.slotId, override.path),
      });
      mismatches++;
      continue;
    }
    const src = override
      ? override.source
      : expandTemplate(tpl.src ?? '', vars, projectVars, extraVars);
    const localPath = override ? override.path : path.join(projectVars.projectFixturesDir, src);
    if (!override && !existsSync(localPath)) {
      if (isOptionalFixtureAbsence(tpl, src)) {
        steps.push({
          name: `fixture:${dst}`,
          status: 'skip',
          detail: `Optional fixture ${src} not present locally`,
        });
        continue;
      }
      steps.push({
        name: `fixture:${dst}`,
        status: 'warn',
        detail: `Template ${src} not found locally`,
      });
      mismatches++;
      continue;
    }
    const rendered = await renderFixtureTemplate(localPath, vars, projectVars, extraVars);
    const localMd5 = md5(rendered);
    const remoteHash = await remoteMd5(`${vars.remoteRepo}/${dst}`);
    let matches = localMd5 === remoteHash;
    if (!matches && remoteHash && (dst === '.skills.local' || dst === '.git/info/exclude')) {
      let content: ExecResult;
      try {
        content = await execOnSlot(vars, `cat ${shellQuote(`${vars.remoteRepo}/${dst}`)}`, {
          timeout: timeoutMs,
        });
      } catch (error) {
        // A lost node read leaves this fixture unverified, without losing sibling slot checks.
        steps.push({
          name: `fixture:${dst}`,
          status: 'warn',
          detail: `${dst} read failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        mismatches++;
        continue;
      }
      matches =
        content.exitCode === 0 &&
        (dst === '.git/info/exclude'
          ? ignoreFixtureMatches(rendered, content.stdout)
          : skillsFixtureMatches(
              rendered,
              content.stdout,
              vars,
              getProjectField(projectJson, 'repo_url'),
            ));
    }
    const context = domainContext(`${tpl.dst}\n${override ? '' : (tpl.src ?? '')}`);
    if (!remoteHash) {
      steps.push({
        name: `fixture:${dst}`,
        status: 'warn',
        detail: `${dst} missing on worker${context}`,
      });
      mismatches++;
    } else if (matches) {
      steps.push({
        name: `fixture:${dst}`,
        status: 'pass',
        detail:
          localMd5 === remoteHash
            ? `${dst} — ${localMd5.slice(0, 8)}${override ? ` (override ${path.basename(override.source)})` : ''}`
            : `${dst} preserves required seed settings and installer additions`,
      });
    } else {
      steps.push({
        name: `fixture:${dst}`,
        status: 'warn',
        detail: `${dst} mismatch (expected ${localMd5.slice(0, 8)}, got ${remoteHash.slice(0, 8)})${context}`,
      });
      mismatches++;
    }
  }

  // Check directories (sentinel-based)
  for (const dir of directories) {
    const dst = expandTemplate(dir.dst, vars, projectVars, extraVars);
    const remoteDirPath = `${vars.remoteRepo}/${dst}`;
    try {
      const dirExists = facts
        ? facts.directories.get(remoteDirPath) === true
        : (await execOnSlot(vars, `test -d ${shellQuote(remoteDirPath)}`, { timeout: timeoutMs }))
            .exitCode === 0;
      if (!dirExists) {
        steps.push({
          name: `fixture:${dst}/`,
          status: 'warn',
          detail: `${dst}/ missing on worker`,
        });
        mismatches++;
        continue;
      }
      if (dir.sentinel) {
        const localSentinel = path.join(projectVars.projectFixturesDir, dir.src, dir.sentinel);
        if (existsSync(localSentinel)) {
          const localContent = await readFile(localSentinel, 'utf-8');
          const localMd5 = md5(localContent);
          const sentinelMd5 = await remoteMd5(`${remoteDirPath}/${dir.sentinel}`);
          if (!sentinelMd5) {
            steps.push({
              name: `fixture:${dst}/`,
              status: 'warn',
              detail: `${dst}/${dir.sentinel} missing on worker`,
            });
            mismatches++;
          } else if (localMd5 === sentinelMd5) {
            steps.push({
              name: `fixture:${dst}/`,
              status: 'pass',
              detail: `${dst}/ — sentinel ${localMd5.slice(0, 8)}`,
            });
          } else {
            steps.push({
              name: `fixture:${dst}/`,
              status: 'warn',
              detail: `${dst}/ sentinel mismatch (${localMd5.slice(0, 8)} vs ${sentinelMd5.slice(0, 8)})`,
            });
            mismatches++;
          }
        } else {
          steps.push({
            name: `fixture:${dst}/`,
            status: 'pass',
            detail: `${dst}/ exists (no local sentinel)`,
          });
        }
      } else {
        steps.push({ name: `fixture:${dst}/`, status: 'pass', detail: `${dst}/ exists` });
      }
    } catch {
      steps.push({
        name: `fixture:${dst}/`,
        status: 'warn',
        detail: `${dst}/ check failed`,
      });
      mismatches++;
    }
  }

  // Confirm the sync generation did not change while hashing remote fixtures: if a sync
  // overlapped (before, during, or after hashing), discard stale drift comparisons and
  // report an explicit inconclusive result.
  const syncAfter = await readFixtureSyncRecord(vars.slotId);
  if (syncAfter.snapshot !== sync.snapshot) {
    return [
      {
        name: 'fixture:sync-record',
        status: 'warn',
        detail: `A fixture sync of ${vars.slotId} overlapped this check; fixture comparison is inconclusive. Next: rerun slot check after sync finishes.`,
      },
    ];
  }

  if (mismatches > 0) {
    steps.push({
      name: 'fixtures.summary',
      status: 'warn',
      detail: `${mismatches} fixture(s) out of sync`,
    });
  }

  return steps;
}

async function checkDevice(
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars?: ProjectVars,
): Promise<CheckStep> {
  const deviceCheck = expandPlatformField('device_check', projectJson, vars, projectVars);
  if (!deviceCheck) {
    return {
      name: 'device',
      status: 'skip',
      detail: `No device check configured for ${vars.platform}`,
    };
  }
  try {
    const result = await execOnSlot(vars, withMachineEnv(deviceCheck, vars));
    if (result.exitCode === 0) {
      const label =
        vars.platform === 'android'
          ? `Emulator ${vars.resourceVars.adb_serial ?? ''} running`
          : vars.platform === 'ios'
            ? `Simulator ${vars.resourceVars.simulator ?? ''} booted`
            : `Device check passed (${vars.platform})`;
      return { name: 'device', status: 'pass', detail: label };
    }
    const label =
      vars.platform === 'android'
        ? `Emulator ${vars.resourceVars.adb_serial ?? ''} not found`
        : vars.platform === 'ios'
          ? `Simulator ${vars.resourceVars.simulator ?? ''} not booted`
          : `Device check failed (${vars.platform})`;
    return { name: 'device', status: 'fail', detail: label };
  } catch {
    return { name: 'device', status: 'fail', detail: `Device check failed for ${vars.platform}` };
  }
}

export async function checkDevServer(
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars: ProjectVars | undefined,
  devServerName: string,
  devServerLog: string,
): Promise<CheckStep[]> {
  const steps: CheckStep[] = [];
  const devCheck = expandHook('dev_server_check', projectJson, vars, projectVars);

  if (devCheck) {
    try {
      const result = await execOnSlot(vars, withMachineEnv(devCheck, vars));
      if (result.exitCode === 0) {
        const port = vars.resourceVars.port ?? '';
        steps.push({
          name: 'devserver',
          status: 'pass',
          detail: `${devServerName} running${port ? ` on port ${port}` : ''}`,
        });
      } else {
        const port = vars.resourceVars.port ?? '';
        steps.push({
          name: 'devserver',
          status: 'fail',
          detail: `${devServerName} not running${port ? ` on port ${port}` : ''}`,
        });
      }
    } catch {
      steps.push({ name: 'devserver', status: 'fail', detail: `${devServerName} check failed` });
    }
  } else {
    steps.push({
      name: 'devserver',
      status: 'skip',
      detail: 'No dev_server_check hook configured',
    });
  }

  // A healthy dev server can be quiet for hours. Old output is not evidence
  // that the live server failed; retain the age check when liveness is absent.
  if (devServerLog) {
    const expandedLog = expandTemplate(devServerLog, vars, projectVars);
    const running = steps.some((step) => step.name === 'devserver' && step.status === 'pass');
    try {
      const result = await execOnSlot(
        vars,
        running
          ? `test -s ${shellQuote(`${vars.remoteRepo}/${expandedLog}`)}`
          : `find ${shellQuote(`${vars.remoteRepo}/${expandedLog}`)} -mmin -5 2>/dev/null | grep -q .`,
      );
      if (result.exitCode === 0) {
        steps.push({
          name: 'devserver.log',
          status: 'pass',
          detail: `${expandedLog} ${running ? 'present; dev server check passed' : 'is recent'}`,
        });
      } else {
        steps.push({
          name: 'devserver.log',
          status: 'warn',
          detail: `${expandedLog} missing or stale (>5 min)`,
        });
      }
    } catch {
      steps.push({ name: 'devserver.log', status: 'warn', detail: `${expandedLog} check failed` });
    }
  }

  return steps;
}

export async function checkHealth(
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars: ProjectVars | undefined,
  readyIndicator: string,
  parseHealthCmd: string,
  progress: HealthProgressOptions = {},
): Promise<CheckStep | null> {
  const onProgress = progress.onProgress ?? (() => {});
  const healthHook = expandHook('health_check', projectJson, vars, projectVars);
  if (!healthHook) return null;

  // First attempt
  let healthValue = await runHealthCheck(vars, healthHook, parseHealthCmd);

  if (healthValue && (!readyIndicator || healthValue === readyIndicator)) {
    return { name: 'health', status: 'pass', detail: `Health — ${healthValue}` };
  }

  // Try unlock + retry
  const unlockHook = expandHook('unlock', projectJson, vars, projectVars);
  let unlockFailure: string | null = null;
  if (unlockHook) {
    onProgress({
      name: 'health',
      status: 'warn',
      detail: `Health not ready (value=${healthValue || 'none'}) — trying unlock...`,
    });
    // Heartbeat through the unlock, the settle wait and the re-read: no window
    // may stay silent past the CLI's idle timeout.
    let phase = 'Unlock still running';
    await withHeartbeat(
      progress,
      'health',
      () => phase,
      async () => {
        unlockFailure = await runUnlockHook(vars, unlockHook);
        phase = 'Re-checking health after unlock';
        // Re-read health even after a failed unlock: the app can reach ready on its own.
        await new Promise((r) => setTimeout(r, 3000));
        healthValue = await runHealthCheck(vars, healthHook, parseHealthCmd);
      },
    );
    if (healthValue && (!readyIndicator || healthValue === readyIndicator)) {
      return { name: 'health', status: 'pass', detail: `Health after unlock — ${healthValue}` };
    }
  }

  const healthDetail = healthValue
    ? `Health responds but value=${healthValue} (expected ${readyIndicator})`
    : 'Health not responding';
  return {
    name: 'health',
    status: 'fail',
    detail: unlockFailure ? `${healthDetail}; ${unlockFailure}` : healthDetail,
  };
}

export interface HealthProgressOptions {
  /** Progress before and during a long unlock, so streaming clients see activity. */
  onProgress?: (step: CheckStep) => void;
  /** Heartbeat interval while the unlock and its health re-read run. */
  heartbeatMs?: number;
}

/**
 * Run `fn` while sending `<detail()> (<N> s)` as a warn step every
 * `heartbeatMs`, so no wait stays silent past the CLI's idle timeout.
 */
async function withHeartbeat<T>(
  progress: HealthProgressOptions,
  name: string,
  detail: () => string,
  fn: () => Promise<T>,
): Promise<T> {
  const onProgress = progress.onProgress ?? (() => {});
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    const elapsedS = Math.round((Date.now() - startedAt) / 1000);
    onProgress({ name, status: 'warn', detail: `${detail()} (${elapsedS} s)` });
  }, progress.heartbeatMs ?? UNLOCK_HEARTBEAT_MS);
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Progress interval while the unlock hook runs: under the CLI's 30 s
 * no-activity timeout, which fleet broadcasts (also every 30 s) cannot be
 * relied on to beat.
 */
export const UNLOCK_HEARTBEAT_MS = 15_000;

/**
 * Bound for one unlock hook run. A timeout reports as exit 124, not a throw
 * (remote transport waits this budget plus a grace). On iOS sim slots the call
 * takes ~12 s; on a degraded physical Android slot (app detached) the harness
 * took 83-186 s before the action, so this bound does not cover that slot and
 * it reports the timeout instead.
 */
export const UNLOCK_HOOK_TIMEOUT_MS = 120_000;

/**
 * Run the project's unlock hook. Returns null when it exits 0, otherwise a
 * failure detail with the exit code and the tail of its output. Callers still
 * re-read health afterwards and report the failure only if health stays down.
 */
export async function runUnlockHook(
  vars: SlotVars,
  unlockHook: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | null> {
  const result = await execOnSlot(
    vars,
    withMachineEnv(`cd ${shellQuote(vars.remoteRepo)} && ${unlockHook} 2>&1`, vars),
    {
      timeout: Math.min(options.timeoutMs ?? UNLOCK_HOOK_TIMEOUT_MS, UNLOCK_HOOK_TIMEOUT_MS),
      signal: options.signal,
    },
  );
  options.signal?.throwIfAborted();
  if (result.exitCode === 0) return null;
  const tail = `${result.stdout}\n${result.stderr}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' | ');
  console.log(`[unlock] ${vars.slotId}: hook exited ${result.exitCode}: ${tail}`);
  return `unlock hook exited ${result.exitCode}${tail ? `: ${tail}` : ''}`;
}

async function checkCleanup(vars: SlotVars): Promise<CheckStep> {
  try {
    const result = await execOnSlot(
      vars,
      `cd ${shellQuote(vars.remoteRepo)} && ls benchmark-report.md 2>/dev/null`,
    );
    if (result.stdout.trim()) {
      await execOnSlot(
        vars,
        `cd ${shellQuote(vars.remoteRepo)} && rm -f benchmark-report.md 2>/dev/null`,
      );
      return { name: 'cleanup', status: 'pass', detail: `Cleaned: benchmark-report.md` };
    }
    return { name: 'cleanup', status: 'pass', detail: 'No stale files' };
  } catch {
    return { name: 'cleanup', status: 'pass', detail: 'No stale files' };
  }
}

async function checkTmux(vars: SlotVars): Promise<CheckStep> {
  try {
    const session = await resolveTmuxSession(vars.slotId, vars);
    const result = await execOnSlot(
      vars,
      tmuxShellSnippet(`has-session -t ${shellQuote(session)} 2>/dev/null`),
    );
    if (result.exitCode === 0) {
      return { name: 'tmux', status: 'pass', detail: `tmux session ${session} exists` };
    }
    // Create it
    await execOnSlot(
      vars,
      tmuxShellSnippet(
        `new-session -d -s ${shellQuote(session)} -c ${shellQuote(vars.remoteRepo)}`,
      ),
    );
    return { name: 'tmux', status: 'pass', detail: `tmux session ${session} created` };
  } catch {
    return {
      name: 'tmux',
      status: 'warn',
      detail: `tmux session ${vars.session} could not be verified`,
    };
  }
}

// ─── Helpers ───

function md5(content: string): string {
  return createHash('md5').update(content).digest('hex');
}

/** Hashes and directory tests a fixture check needs: one remote command, or in-process reads. */
interface RemoteFixtureFacts {
  /** File path to md5, or null when the file is missing or unreadable. */
  md5: Map<string, string | null>;
  directories: Map<string, boolean>;
}

/** Read errors the shell hash prints as an empty line: the file is absent or unreadable. */
const UNREADABLE_FIXTURE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'ELOOP']);
const LOCAL_FIXTURE_HASH_LIMIT = 4096;
/** md5 of local fixture files, reused while the file keeps its size, mtime and inode. */
const localFixtureHashes = new Map<string, { stamp: string; md5: string }>();

function unreadableFixture(error: unknown): boolean {
  return UNREADABLE_FIXTURE_CODES.has((error as NodeJS.ErrnoException).code ?? '');
}

async function localFixtureMd5(file: string): Promise<string | null> {
  let stats: BigIntStats;
  try {
    stats = await stat(file, { bigint: true });
  } catch (error) {
    if (!unreadableFixture(error)) throw error;
    localFixtureHashes.delete(file);
    return null;
  }
  // md5sum prints nothing for a directory or other non-file.
  if (!stats.isFile()) {
    localFixtureHashes.delete(file);
    return null;
  }
  const stamp = `${stats.size}:${stats.mtimeNs}:${stats.ino}`;
  const cached = localFixtureHashes.get(file);
  if (cached?.stamp === stamp) return cached.md5;
  let content: Buffer;
  try {
    content = await readFile(file);
  } catch (error) {
    if (!unreadableFixture(error)) throw error;
    localFixtureHashes.delete(file);
    return null;
  }
  const digest = createHash('md5').update(content).digest('hex');
  localFixtureHashes.delete(file);
  if (localFixtureHashes.size >= LOCAL_FIXTURE_HASH_LIMIT) {
    const oldest = localFixtureHashes.keys().next().value;
    if (oldest !== undefined) localFixtureHashes.delete(oldest);
  }
  // A write between the stat and the read stores newer bytes under the older stamp; the next
  // check sees the new stamp and hashes again, so a stale digest is never served.
  localFixtureHashes.set(file, { stamp, md5: digest });
  return digest;
}

async function localDirectoryExists(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch (error) {
    // `test -d` is false for an absent or unreadable path.
    if (unreadableFixture(error)) return false;
    throw error;
  }
}

/** The same facts as the batched shell read, for a slot whose files this process can read. */
async function localFixtureFacts(
  files: string[],
  directories: string[],
): Promise<RemoteFixtureFacts> {
  const md5s = new Map<string, string | null>();
  for (const file of files) md5s.set(file, await localFixtureMd5(file));
  const found = new Map<string, boolean>();
  for (const directory of directories) found.set(directory, await localDirectoryExists(directory));
  return { md5: md5s, directories: found };
}

/**
 * One command answers every fixture question for a slot: a line per file (its md5, or empty) and
 * then a line per directory (1 or 0). Undefined when the batch itself fails, so the caller falls
 * back to the per-item reads and their existing failure handling.
 */
async function remoteFixtureFacts(
  vars: SlotVars,
  files: string[],
  directories: string[],
  timeoutMs?: number,
): Promise<RemoteFixtureFacts | undefined> {
  if (!files.length && !directories.length) return { md5: new Map(), directories: new Map() };
  if (slotFilesReadInProcess(vars)) {
    try {
      return await localFixtureFacts(files, directories);
    } catch (error) {
      // An unexpected file-system error (not an absent or unreadable fixture) leaves the
      // per-item fallback to report each fixture's own failure, as a failed batch does.
      console.warn(
        `[slot-check] local fixture read failed for ${vars.slotId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
  const hash = (file: string) =>
    `printf '%s\\n' "$( (md5sum ${shellQuote(file)} 2>/dev/null || md5 -q ${shellQuote(file)} 2>/dev/null) | awk '{print $1}')"`;
  const test = (dir: string) => `if test -d ${shellQuote(dir)}; then echo 1; else echo 0; fi`;
  let result: ExecResult;
  try {
    result = await execOnSlot(vars, [...files.map(hash), ...directories.map(test)].join('; '), {
      timeout: timeoutMs,
    });
  } catch (error) {
    // The per-item fallback reports each fixture's own failure, as before batching.
    console.warn(
      `[slot-check] batched fixture read failed for ${vars.slotId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  const lines = result.stdout.split('\n');
  if (result.exitCode !== 0 || lines.length < files.length + directories.length) return undefined;
  return {
    md5: new Map(files.map((file, index) => [file, lines[index].trim() || null])),
    directories: new Map(
      directories.map((dir, index) => [dir, lines[files.length + index].trim() === '1']),
    ),
  };
}

async function getRemoteMd5(
  vars: SlotVars,
  remotePath: string,
  timeoutMs?: number,
): Promise<string | null> {
  try {
    // Try md5sum first (Linux), then md5 -q (macOS)
    let result = await execOnSlot(
      vars,
      `md5sum ${shellQuote(remotePath)} 2>/dev/null | awk '{print $1}'`,
      { timeout: timeoutMs },
    );
    if (result.exitCode === 0 && result.stdout.trim()) return result.stdout.trim();
    result = await execOnSlot(vars, `md5 -q ${shellQuote(remotePath)} 2>/dev/null`, {
      timeout: timeoutMs,
    });
    if (result.exitCode === 0 && result.stdout.trim()) return result.stdout.trim();
    return null;
  } catch {
    return null;
  }
}

export async function runHealthCheck(
  vars: SlotVars,
  healthHook: string,
  parseHealthCmd: string,
  options: {
    timeoutMs?: number;
    logPrefix?: string;
    signal?: AbortSignal;
    projectJson?: RawProjectJson;
    projectVars?: ProjectVars;
    /** The run's effective domain for the project's domain command env; default the slot's. */
    domain?: string;
  } = {},
): Promise<string> {
  const started = Date.now();
  try {
    const result = await execOnSlot(
      vars,
      withProjectMachineEnv(
        `cd ${shellQuote(vars.remoteRepo)} && ${healthHook} 2>/dev/null`,
        vars,
        options.projectJson ?? {},
        options.projectVars,
        options.domain,
      ),
      { timeout: options.timeoutMs, signal: options.signal },
    );
    options.signal?.throwIfAborted();
    const raw = result.stdout.trim();
    console.log(
      `[${options.logPrefix ?? 'prepare'}] health check: cmd="${healthHook}" raw="${raw}" exit=${result.exitCode} stderr="${result.stderr.slice(0, 100)}"`,
    );
    if (result.exitCode !== 0) return '';
    if (!raw) return '';
    if (!parseHealthCmd) return raw;
    const { execLocal } = await import('../../core/exec.js');
    const parsed = await execLocal(`echo '${raw.replaceAll("'", "'\\''")}' | ${parseHealthCmd}`, {
      signal: options.signal,
      timeout:
        options.timeoutMs == null
          ? undefined
          : Math.max(1, options.timeoutMs - (Date.now() - started)),
    });
    options.signal?.throwIfAborted();
    return parsed.exitCode === 0 ? parsed.stdout.trim() : '';
  } catch {
    assertCleanupCurrent();
    options.signal?.throwIfAborted();
    return '';
  }
}
