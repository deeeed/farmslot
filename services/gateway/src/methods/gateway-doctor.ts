import { execFile as execFileCb } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  type GatewayDoctorCheck,
  type GatewayDoctorParams,
  type GatewayDoctorResult,
  type GatewayDoctorSection,
  type GatewayDoctorSectionId,
} from '@farmslot/protocol';
import { captureHelperPath } from '@farmslot/protocol/node/capture-helper-path';
import {
  declaredProjectNames,
  evaluateProjectDirsReadiness,
  nodeRequiresProbe,
  projectsDirectory,
  type ReadinessProject,
  type ReadinessReport,
  type RequiresProbe,
} from '@farmslot/slot-config';

import { listOrphanedBacklogQueueItems } from '../backlog/store.js';
import { isLocal } from '../core/exec.js';
import { getGatewayListenSnapshot, remotePairingBlockedHint } from '../core/listen-address.js';
import { gatewayStorageVolumeErrors, storageVolumeError } from '../core/storage-volume.js';
import { shellQuote } from '../core/tmux.js';
import { getAllNodes } from '../fleet/machine-registry.js';
import { loadPoolConfigs, loadProjectConfigs, observedProjectPackRoot } from '../fleet/state.js';
import { backgroundHost, type BackgroundHostStatus } from '../host-services/background/client.js';
import { readLocalCommand } from '../host-services/read-command.js';
import {
  checkGatewayProviderAuth,
  type ProviderAuthPreflightResult,
} from '../llm/auth-preflight.js';
import type { GatewayUpdateClientInterest } from '../resources/gateway-update-observation.js';
import { getReviewConfig } from '../review/templates.js';
import type { RunBundleSpoolStatus } from '../run-completion/retained-artifacts.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { activeAdminCredentialCount } from '../security/credential-store.js';

import { passiveWorkspaceVersions } from './slot/workspace-metadata.js';
import { androidSection, type DoctorCommandResult } from './gateway-doctor-adb.js';
import { nodeParitySection } from './gateway-doctor-parity.js';
import { DOCTOR_SECTION_DEFINITIONS } from './gateway-doctor-sections.js';
import { gatewayStatus } from './gateway-status.js';

const execFile = promisify(execFileCb);
const CHECK_TIMEOUT_MS = 5_000;
export const DOCTOR_HOST_CONCURRENCY = 4;

type GatewayDoctorRunner = () => Promise<GatewayDoctorSection>;

const SECTION_RUNNERS: Record<GatewayDoctorSectionId, GatewayDoctorRunner> = {
  gateway: () => gatewaySection(),
  workspace: workspaceSection,
  readiness: () => readinessSection(),
  capture: captureHelperSection,
  browser: browserSection,
  simulator: simulatorSection,
  android: () => androidSection({ runCommand: runDoctorCommand }),
  'node-parity': () => nodeParitySection(),
};

/**
 * The sections the fleet health monitor reads on its own schedule. Nobody is looking at them, so
 * the gateway section must not count as a viewer: that would keep `git fetch` running forever.
 */
export const monitoredDoctorSections = {
  gateway: () => gatewaySection({ legacyInterest: false }),
  capture: captureHelperSection,
  workspace: workspaceSection,
};

export async function gatewayDoctor(
  params: GatewayDoctorParams = {},
  authRuntime?: GatewayAuthRuntime,
): Promise<GatewayDoctorResult> {
  const sectionIds = requestedDoctorSectionIds(params);
  if (params.run === false) return doctorResult(sectionIds, [], authRuntime);
  const sections = await Promise.all(sectionIds.map((sectionId) => SECTION_RUNNERS[sectionId]()));
  return doctorResult(sectionIds, sections, authRuntime);
}

function requestedDoctorSectionIds(params: GatewayDoctorParams): GatewayDoctorSectionId[] {
  if (params.sectionId && params.sectionIds?.length) {
    throw new Error('gateway.doctor accepts sectionId or sectionIds, not both');
  }
  const requested = params.sectionId
    ? [params.sectionId]
    : params.sectionIds && params.sectionIds.length > 0
      ? params.sectionIds
      : DOCTOR_SECTION_DEFINITIONS.map((section) => section.id);
  const requestedSet = new Set(requested.map(assertDoctorSectionId));
  return DOCTOR_SECTION_DEFINITIONS.map((section) => section.id).filter((sectionId) =>
    requestedSet.has(sectionId),
  );
}

function assertDoctorSectionId(sectionId: string): GatewayDoctorSectionId {
  if (sectionId in SECTION_RUNNERS) return sectionId as GatewayDoctorSectionId;
  throw new Error(`Unknown gateway.doctor sectionId: ${sectionId}`);
}

function doctorResult(
  requestedSectionIds: GatewayDoctorSectionId[],
  sections: GatewayDoctorSection[],
  authRuntime?: GatewayAuthRuntime,
): GatewayDoctorResult {
  const checks = sections.flatMap((section) => section.checks);
  return {
    generatedAt: new Date().toISOString(),
    availableSections: DOCTOR_SECTION_DEFINITIONS,
    requestedSectionIds,
    summary: {
      ok: checks.filter((check) => check.ok && !check.warn).length,
      warn: checks.filter((check) => check.ok && check.warn).length,
      fail: checks.filter((check) => !check.ok).length,
    },
    sections,
    ...(authRuntime ? { identityState: identityState(authRuntime) } : {}),
  };
}

function identityState(
  runtime: GatewayAuthRuntime,
): NonNullable<GatewayDoctorResult['identityState']> {
  const store = runtime.store.snapshot();
  if (store.activatedAt !== null) {
    return activeAdminCredentialCount(store) > 0
      ? 'activated-with-admin'
      : 'activated-without-admin';
  }
  return runtime.resolver.isSoloMode() ? 'solo-mode' : 'never-latched-non-loopback';
}

async function loadGatewayProviderAuthResult(): Promise<ProviderAuthPreflightResult> {
  const projects = await loadProjectConfigs().catch(() => []);
  const reviewConfigs = (
    await Promise.all(
      projects.map(async (project) => {
        const cfg = await getReviewConfig(project.name).catch(() => null);
        if (!cfg?.enabled) return null;
        return { project: project.name, enabled: true, runner: cfg.runner, model: cfg.model };
      }),
    )
  ).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  return checkGatewayProviderAuth({ reviewConfigs });
}

async function gatewaySection(
  interest?: GatewayUpdateClientInterest,
): Promise<GatewayDoctorSection> {
  const checks: GatewayDoctorCheck[] = [];
  const [status, providerAuth] = await Promise.all([
    gatewayStatus(undefined, interest),
    loadGatewayProviderAuthResult(),
  ]);
  checks.push({
    id: 'gateway-version',
    label: 'Gateway',
    ok: true,
    detail: `version ${status.version}`,
  });
  const listen = status.listen ?? getGatewayListenSnapshot();
  if (listen) {
    checks.push({
      id: 'gateway-listen',
      label: 'Companion LAN pairing',
      ok: listen.remotePairingAllowed,
      warn: !listen.remotePairingAllowed,
      detail: listen.remotePairingAllowed
        ? `listening on ${listen.host}:${listen.port} (remote devices can connect)`
        : remotePairingBlockedHint(listen.host, listen.port),
      hint: listen.remotePairingAllowed
        ? undefined
        : 'Restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev with an activated credential store) or run farmslot up.',
    });
  }
  checks.push({
    id: 'gateway-update',
    label: 'Farmslot checkout',
    ok: !status.update.error,
    warn: status.update.updateAvailable,
    detail: status.update.error
      ? status.update.error
      : status.update.updateAvailable
        ? `${status.update.commitsBehind} commit(s) behind origin/${status.update.branch}`
        : `up to date at ${status.update.localSha || 'unknown sha'}`,
    hint: status.update.updateAvailable ? status.update.updateCommand : undefined,
  });
  const nodes = getAllNodes();
  const localMachine = os.hostname().replace(/\.local$/, '');
  const localNodeUp = nodes.some((n) => n.machine === localMachine);
  const remoteCount = nodes.filter((n) => n.machine !== localMachine).length;
  checks.push({
    id: 'nodes',
    label: 'Nodes',
    ok: true,
    // The local node is what powers live monitoring (branch/file/screen/resource watches)
    // for local slots and the machine's fleet presence — warn when it is absent (degraded).
    warn: !localNodeUp,
    detail: localNodeUp
      ? `local node connected${remoteCount > 0 ? ` (+${remoteCount} remote)` : ''}`
      : nodes.length === 0
        ? 'no node connected — monitoring degraded (slots still run)'
        : `local node not connected (${remoteCount} remote) — local monitoring degraded`,
    hint: localNodeUp
      ? undefined
      : 'Live branch/file/screen/resource watches are off until a node connects. `farmslot up` co-launches the local node; remote machines: bash scripts/deploy-node.sh <machine>.',
  });
  checks.push(backgroundHostCheck(backgroundHost.status()));
  const orphanedQueueItems = listOrphanedBacklogQueueItems();
  checks.push({
    id: 'queue-orphans',
    label: 'Dispatch queue integrity',
    ok: orphanedQueueItems.length === 0,
    detail:
      orphanedQueueItems.length === 0
        ? 'no orphaned backlog-linked queue items'
        : `${orphanedQueueItems.length} queued item(s) reference missing backlog records`,
    hint:
      orphanedQueueItems.length > 0
        ? 'Remove orphaned items from Upcoming Work on #runs or restore .backlog.json before re-enqueueing.'
        : undefined,
  });
  checks.push(providerAuthCheck(providerAuth));
  return { id: 'gateway', label: 'Gateway', checks };
}

export function providerAuthCheck(result: ProviderAuthPreflightResult): GatewayDoctorCheck {
  const base = { id: 'provider-auth', label: 'LLM provider auth' };
  if (result.issues.length === 0) {
    return {
      ...base,
      ok: true,
      detail: `auth present for ${result.checkedProviders.join(', ')}`,
    };
  }
  const hasError = result.issues.some((issue) => issue.severity === 'error');
  const hints = [...new Set(result.issues.map((issue) => issue.hint))];
  return {
    ...base,
    ok: !hasError,
    ...(!hasError ? { warn: true } : {}),
    detail: result.issues.map((issue) => issue.detail).join('; '),
    hint: hints.join('  '),
  };
}

/** Whether background probes (local fleet checks, the decision walk) can run, and why not. */
const TOOL_MISSING = '__farmslot_requires_tool_missing__';

/**
 * Tool version probes go through the read-command host service (the background host when it
 * is active, else a local exec). Only the gateway's own environment is readable here, so
 * node-scoped variables report unknown.
 */
function gatewayRequiresProbe(): RequiresProbe {
  return {
    ...nodeRequiresProbe(process.env, { gateway: process.env }, 'gateway process'),
    toolVersion: async (command, args) => {
      const result = await readLocalCommand(
        `command -v ${shellQuote(command)} >/dev/null 2>&1 || { echo ${TOOL_MISSING}; exit 0; }; ${[command, ...args].map(shellQuote).join(' ')}`,
        { cwd: os.homedir(), timeout: CHECK_TIMEOUT_MS },
      );
      const output = `${result.stdout}\n${result.stderr}`;
      if (result.exitCode === 0 && result.stdout.trim() === TOOL_MISSING) {
        return { status: 'missing', output: '' };
      }
      return result.exitCode === 0
        ? { status: 'ok', output }
        : {
            status: 'failed',
            output,
            failure: result.spawnErrorCode ?? `exit ${result.exitCode}`,
          };
    },
  };
}

/**
 * The projects the gateway loads: declared source names or the projects dir. A source-bound pack
 * is read at the root the gateway's own config load last resolved, so a readiness read starts no
 * lock, materialization or tree verification of its own.
 */
async function gatewayReadinessProjects(projectsDir: string): Promise<ReadinessProject[]> {
  const declared = declaredProjectNames();
  const names = declared ?? (await readdir(projectsDir).catch(missingDirAsEmpty));
  const selection: ReadinessProject[] = [];
  for (const name of [...names].sort()) {
    if (!declared) {
      // A legacy entry without project.json is not a project (a README, a bare dir).
      const dir = path.join(projectsDir, name);
      if (existsSync(path.join(dir, 'project.json'))) selection.push({ name, dir });
      continue;
    }
    // A declared pack is always reported: red when its current source has no loaded config.
    const dir = observedProjectPackRoot(name);
    const error =
      dir === undefined
        ? `the gateway has no loaded config for ${name}'s current source; retry once it loads, or check the gateway log`
        : existsSync(path.join(dir, 'project.json'))
          ? undefined
          : `${name}'s loaded source no longer has project.json at ${dir}`;
    selection.push({ name, dir: dir ?? path.join(projectsDir, name), ...(error ? { error } : {}) });
  }
  return selection;
}

/** No projects dir yet means no projects; any other read failure propagates. */
function missingDirAsEmpty(error: NodeJS.ErrnoException): string[] {
  if (error.code === 'ENOENT') return [];
  throw error;
}

/** Same evaluator as `farmslot doctor --json` and `farmslot init`. */
export async function readinessSection(
  evaluate: () => Promise<ReadinessReport> = async () => {
    const projectsDir = projectsDirectory();
    return evaluateProjectDirsReadiness(
      projectsDir,
      await gatewayReadinessProjects(projectsDir),
      gatewayRequiresProbe(),
    );
  },
): Promise<GatewayDoctorSection> {
  const report = await evaluate();
  const checks: GatewayDoctorCheck[] =
    report.projects.length === 0
      ? [
          {
            id: 'readiness:none',
            label: 'Pack requires',
            ok: true,
            detail: `No project in ${report.projectsDir} declares requires.`,
          },
        ]
      : report.projects.flatMap((project) =>
          project.checks.map((check) => ({
            id: `readiness:${check.id}`,
            label: `${project.project}: ${check.kind} ${check.name}`,
            ok: check.status !== 'red',
            ...(check.status === 'yellow' ? { warn: true } : {}),
            detail: `[${check.status}] ${check.detail}`,
            ...(check.status !== 'green' && (check.fix || check.hint)
              ? { hint: [check.fix, check.hint].filter(Boolean).join('  ') }
              : {}),
          })),
        );
  return { id: 'readiness', label: 'Pack readiness', checks };
}

export function backgroundHostCheck(status: BackgroundHostStatus): GatewayDoctorCheck {
  const base = { id: 'background-host', label: 'Background process' };
  const failures = Object.entries(status.failures)
    .filter(([, failure]) => failure.at >= status.since)
    .map(([operation, failure]) => `${operation}: ${failure.message}`);
  switch (status.state) {
    case 'disabled':
      return {
        ...base,
        ok: true,
        warn: true,
        detail: 'disabled: fleet probes and the decision walk run on the request loop',
        hint: 'Unset FARMSLOT_GATEWAY_BACKGROUND=0 and restart the gateway to move them off it.',
      };
    case 'stopped':
      return { ...base, ok: true, detail: 'not started: background probes run in-process' };
    case 'restarting': {
      const exit = status.lastExit
        ? ` (exit code ${status.lastExit.code}, signal ${status.lastExit.signal})`
        : '';
      return {
        ...base,
        ok: false,
        detail:
          `down since ${status.since}${exit}, restart ${status.restarts} pending. ` +
          'Fleet refreshes fail until it is back, so the fleet stays stale and nothing is dispatchable.',
        hint: 'Read the [background] lines in the gateway log. FARMSLOT_GATEWAY_BACKGROUND=0 runs these probes in-process after a restart.',
      };
    }
    case 'starting':
    case 'ready': {
      const memory =
        status.rssBytes === undefined ? '' : `, ${Math.round(status.rssBytes / 1_048_576)} MB`;
      const process =
        status.state === 'starting'
          ? `starting since ${status.since}`
          : `running (pid ${status.pid}${memory}, ${status.restarts} restart(s))`;
      return {
        ...base,
        ok: true,
        ...(failures.length || status.state === 'starting' ? { warn: true } : {}),
        detail: failures.length ? `${process}; failed: ${failures.join('; ')}` : process,
      };
    }
  }
}

async function workspaceSection(): Promise<GatewayDoctorSection> {
  const [projects, pools] = await Promise.all([loadProjectConfigs(), loadPoolConfigs()]);
  const slots = pools.flatMap((pool) => pool.slots.map((slot) => ({ pool, slot })));
  const [metadata, spool] = await Promise.all([
    passiveWorkspaceVersions(
      slots.map(({ slot }) => ({ slot: slot.id })),
      new Map(),
      true,
      DOCTOR_HOST_CONCURRENCY,
    ),
    import('../run-completion/retained-artifacts.js').then((mod) => mod.runBundleSpoolStatus()),
  ]);
  const borrowed = [...metadata].flatMap(([slotId, value]) =>
    value.alternatesPath ? [`${slotId}: ${value.alternatesPath}`] : [],
  );
  const indexFindings = (kind: 'indexErrors' | 'indexWarnings' | 'indexNotes') =>
    [...metadata].flatMap(([slotId, value]) =>
      (value[kind] ?? []).map((finding) => `${slotId}: ${finding}`),
    );
  const indexErrors = indexFindings('indexErrors');
  const indexWarnings = indexFindings('indexWarnings');
  const unverified = slots.filter(({ slot }) => !metadata.has(slot.id)).map(({ slot }) => slot.id);
  const storageErrors = [
    ...gatewayStorageVolumeErrors(),
    ...slots.flatMap(({ pool, slot }) => {
      const error = isLocal(pool.host, pool.machine) && storageVolumeError(slot.repo);
      return error ? [`${slot.id}: ${error}`] : [];
    }),
  ];
  return {
    id: 'workspace',
    label: 'Workspace',
    checks: [
      {
        id: 'git-object-stores',
        label: 'Slot Git object stores and indexes',
        ok: borrowed.length === 0 && indexErrors.length === 0,
        ...(unverified.length || indexWarnings.length ? { warn: true } : {}),
        detail: [
          [
            ...borrowed,
            ...indexErrors,
            ...indexWarnings,
            ...(unverified.length ? [`Not inspected: ${unverified.join(', ')}`] : []),
          ].join('\n') ||
            `No Git alternates or broken index cache trees found in ${metadata.size} slot(s)`,
          ...indexFindings('indexNotes'),
        ].join('\n'),
        hint:
          borrowed.length || indexErrors.length
            ? 'Repair idle object stores or derived index cache trees; leave active slots unchanged.'
            : undefined,
      },
      {
        id: 'storage-volumes',
        label: 'Storage volumes',
        ok: storageErrors.length === 0,
        detail: storageErrors.length
          ? storageErrors.join('\n')
          : 'Configured local slot and store volumes are available',
        hint: storageErrors.length
          ? 'Reconnect the missing volume. Do not recreate its storage folders on another disk.'
          : undefined,
      },
      ...(spool ? [runBundleSpoolCheck(spool)] : []),
      {
        id: 'projects',
        label: 'Projects',
        ok: projects.length > 0,
        detail:
          projects.length > 0 ? `${projects.length} project(s) imported` : 'no projects imported',
        hint: projects.length === 0 ? 'Run `farmslot project add <pack> --no-setup`.' : undefined,
      },
      {
        id: 'slots',
        label: 'Slots',
        ok: slots.length > 0,
        detail: slots.length > 0 ? `${slots.length} slot(s) configured` : 'no slots configured',
        hint:
          slots.length === 0
            ? 'Run `farmslot project add <pack> --slots 3 --no-setup`.'
            : undefined,
      },
    ],
  };
}

const mib = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

/** The hot run-bundle spool: pending archival, bytes against its cap, and a cold-offline notice. */
export function runBundleSpoolCheck(spool: RunBundleSpoolStatus): GatewayDoctorCheck {
  const full = spool.bytes >= spool.maxBytes;
  return {
    id: 'run-bundle-spool',
    label: 'Run-bundle spool',
    ok: !full && !spool.error,
    ...(spool.coldOffline || spool.bundles ? { warn: true } : {}),
    detail: [
      `${spool.bundles} bundle(s) pending archive, ${mib(spool.bytes)} of ${mib(spool.maxBytes)} in ${spool.root}`,
      ...(spool.coldOffline ? [`Cold store offline: ${spool.coldOffline}`] : []),
      ...(spool.error ? [`Spool unreadable: ${spool.error}`] : []),
    ].join('\n'),
    hint: spool.coldOffline
      ? 'Reconnect the run-bundle archive volume; settled bundles then move out of the spool.'
      : undefined,
  };
}

let captureCheck: Promise<GatewayDoctorSection> | undefined;

/** One capture-helper doctor at a time: two would fight over the host's one capture slot. */
function captureHelperSection(): Promise<GatewayDoctorSection> {
  captureCheck ??= checkCaptureHelper().finally(() => (captureCheck = undefined));
  return captureCheck;
}

async function checkCaptureHelper(): Promise<GatewayDoctorSection> {
  const helper = captureHelperPath();
  const command = await runDoctorCommand(helper, ['doctor', '--json']);
  const failed = captureDoctorFailures(command.stdout);
  const ok = command.ok && failed?.length === 0;
  // Another capture holds the host's one capture slot: the helper works, it is in use.
  const busy = !!failed?.length && failed.every(({ code }) => code === 'capture_busy');
  return {
    id: 'capture',
    label: 'Evidence capture',
    checks: [
      {
        id: 'capture-helper',
        label: 'capture-helper',
        ok: ok || busy,
        ...(busy ? { warn: true } : {}),
        detail: ok
          ? `${helper} doctor passed`
          : failed?.map(({ message, code }) => message ?? code ?? 'failed check').join('; ') ||
            command.stderr ||
            command.stdout ||
            'capture-helper doctor failed',
        hint:
          ok || busy
            ? undefined
            : 'Install the external capture-helper package and run `capture-helper doctor --open-permissions`.',
      },
    ],
  };
}

async function browserSection(): Promise<GatewayDoctorSection> {
  const [chrome, cdp] = await Promise.all([
    runShell(
      'command -v google-chrome || command -v chromium || test -d "/Applications/Google Chrome.app" || test -d "/Applications/Chromium.app"',
    ),
    runShell('pgrep -fl "remote-debugging-port" | head -1'),
  ]);
  return {
    id: 'browser',
    label: 'Browser/CDP',
    checks: [
      {
        id: 'chromium',
        label: 'Chromium browser',
        ok: chrome.ok,
        detail: chrome.ok ? 'Chrome/Chromium available' : 'Chrome/Chromium not found',
        hint: chrome.ok ? undefined : 'Install Google Chrome or Chromium for CDP validation.',
      },
      {
        id: 'cdp',
        label: 'CDP session',
        ok: true,
        warn: !cdp.ok,
        detail: cdp.ok
          ? cdp.stdout.trim()
          : 'no browser currently running with remote-debugging-port',
        hint: cdp.ok
          ? undefined
          : 'Farmslot can launch CDP Chrome when a browser slot/demo starts.',
      },
    ],
  };
}

async function simulatorSection(): Promise<GatewayDoctorSection> {
  const mac = os.platform() === 'darwin';
  const simctl = mac ? await runDoctorCommand('xcrun', ['simctl', 'list', 'devices', '-j']) : null;
  return {
    id: 'simulator',
    label: 'iOS simulator',
    checks: [
      {
        id: 'simctl',
        label: 'simctl',
        ok: !mac || Boolean(simctl?.ok),
        warn: !mac,
        detail: !mac
          ? 'not macOS; iOS simulator unavailable'
          : simctl?.ok
            ? 'simctl available'
            : simctl?.stderr || 'simctl failed',
        hint: mac && !simctl?.ok ? 'Install Xcode and run `xcode-select --install`.' : undefined,
      },
    ],
  };
}

async function runShell(script: string): Promise<DoctorCommandResult> {
  return runDoctorCommand('bash', ['-lc', script]);
}

export async function runDoctorCommand(
  command: string,
  args: string[],
): Promise<DoctorCommandResult> {
  try {
    const result = await execFile(command, args, {
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const err = error as {
      stdout?: string;
      stderr?: string;
      message?: string;
      code?: string;
      killed?: boolean;
    };
    return {
      ok: false,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
      ...(typeof err.message === 'string' && err.message ? { message: err.message } : {}),
      ...(typeof err.code === 'string' ? { code: err.code } : {}),
      ...(err.killed ? { killed: true } : {}),
    };
  }
}

/** The required checks that failed, or undefined when stdout is no doctor report. */
function captureDoctorFailures(stdout: string) {
  if (!stdout.trim()) return undefined;
  try {
    const parsed = JSON.parse(stdout) as {
      checks?: Array<{ code?: string; message?: string; ok?: boolean; required?: boolean }>;
    };
    return (parsed.checks ?? []).filter((check) => !check.ok && check.required !== false);
  } catch {
    // Older or broken capture-helper builds can print non-JSON; treat that as a failed doctor check.
    return undefined;
  }
}
