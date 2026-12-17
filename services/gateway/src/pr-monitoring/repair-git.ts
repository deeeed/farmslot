import { existsSync } from 'node:fs';
import path from 'node:path';

import {
  isTerminalRunStatus,
  type MonitoredPRIdentity,
  monitoredPRKey,
  parseGitHubPullUrl,
  type PRMonitor,
  type PRRepairTier,
  type Run,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { shellQuote } from '../core/tmux.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { loadFleetStatus, loadPoolConfigs } from '../fleet/state.js';
import { readLocalCommand } from '../host-services/read-command.js';
import { runWithPrincipalOwner } from '../security/work-originator.js';

import { ghCliEnvForAccount, resolvePRSourceAccount } from './github-account.js';

export interface ActiveRepairOwnership {
  blocked: boolean;
  activeRef?: string;
  reason?: string;
}

/** Unified quiescence guard shared by stopMonitoring, terminal cleanup, periodic sweep, and prune. */
export function findActiveRepairOwnership(
  monitor: PRMonitor,
  runs: readonly Run[],
  workspaceId?: string,
): ActiveRepairOwnership {
  const ws = monitor.repairWorkspace;
  const targetWsId = workspaceId ?? ws?.workspaceId;
  const prKey = monitoredPRKey(monitor.config.pr);
  const activeRun = runs.find(
    (entry) =>
      !isTerminalRunStatus(entry.status) &&
      entry.prWork?.kind === 'repair' &&
      (entry.prWork.sourceId === monitor.id || monitoredPRKey(entry.prWork.pr) === prKey),
  );
  if (activeRun) {
    return {
      blocked: true,
      activeRef: activeRun.id,
      reason: `active repair run ${activeRun.id} (${activeRun.status})`,
    };
  }
  const openRepair = (monitor.repairs ?? []).find(
    (entry) =>
      (entry.state === 'running' || entry.state === 'queued') &&
      (!targetWsId || !entry.workspaceId || entry.workspaceId === targetWsId),
  );
  if (openRepair) {
    const ref = openRepair.runId ?? openRepair.id;
    return {
      blocked: true,
      activeRef: ref,
      reason: `open repair ${ref} (${openRepair.state})`,
    };
  }
  if (ws && ws.state === 'active' && (!workspaceId || ws.workspaceId === workspaceId)) {
    return {
      blocked: true,
      activeRef: ws.workspaceId,
      reason: `active repair workspace ${ws.workspaceId}`,
    };
  }
  return { blocked: false };
}

export function parseGitRemoteHostAndRepo(
  remoteUrl: string,
): { host: string; repo: string; protocol: 'https' | 'http' | 'ssh' } | null {
  const trimmed = remoteUrl.trim();
  const scp = /^(?:[^@\s]+@)?([a-z0-9.-]+):([^/\s]+\/[^\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    return { host: scp[1]!.toLowerCase(), repo: scp[2]!.replace(/\.git$/i, ''), protocol: 'ssh' };
  }
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (proto !== 'https' && proto !== 'http' && proto !== 'ssh') return null;
    const parts = parsed.pathname
      .replace(/^\/+/, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
      .split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    return {
      host: parsed.hostname.toLowerCase(),
      repo: `${parts[0]}/${parts[1]}`,
      protocol: proto,
    };
  } catch {
    return null;
  }
}

export async function runRepairGitResult(
  repoOrCwd: string,
  args: string[],
  options: {
    env?: Record<string, string>;
    credentialHost?: string;
    credentialToken?: string;
  } = {},
) {
  let credentialArgs: string[] = [];
  if (options.credentialToken) {
    if (!options.credentialHost || !/^[a-z0-9.-]+$/i.test(options.credentialHost)) {
      throw new Error('Credentialed git push requires a verified credentialHost');
    }
    const hostKey = `credential.https://${options.credentialHost.toLowerCase()}.helper`;
    credentialArgs = [
      '-c',
      'credential.helper=',
      '-c',
      `${hostKey}=`,
      '-c',
      `${hostKey}=!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$FARMSLOT_GIT_TOKEN"; }; f`,
    ];
  }
  const command = [
    'git',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    ...credentialArgs,
    '-C',
    repoOrCwd,
    ...args,
  ]
    .map(shellQuote)
    .join(' ');
  const env =
    options.env || options.credentialToken
      ? {
          ...(options.env ?? {}),
          GIT_TERMINAL_PROMPT: '0',
          ...(options.credentialToken ? { FARMSLOT_GIT_TOKEN: options.credentialToken } : {}),
        }
      : undefined;
  return readLocalCommand(command, { cwd: repoOrCwd, timeout: 60_000, ...(env ? { env } : {}) });
}

export async function runRepairGit(
  repoOrCwd: string,
  args: string[],
  options: {
    env?: Record<string, string>;
    credentialHost?: string;
    credentialToken?: string;
  } = {},
): Promise<string> {
  const result = await runRepairGitResult(repoOrCwd, args, options);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`);
  }
  return result.stdout.trim();
}

export async function verifyRepairPushRemote(params: {
  checkoutPath: string;
  remoteName?: string;
  expectedHost: string;
  expectedRepo: string;
}): Promise<{ pushUrl: string; isLocalPath: boolean; protocol?: 'https' | 'http' | 'ssh' }> {
  const remoteName = params.remoteName ?? 'origin';
  const pushUrl = await runRepairGit(params.checkoutPath, [
    'remote',
    'get-url',
    '--push',
    remoteName,
  ]);
  if (
    path.isAbsolute(pushUrl) ||
    pushUrl.startsWith('./') ||
    pushUrl.startsWith('../') ||
    /^file:\/\//i.test(pushUrl)
  ) {
    return { pushUrl, isLocalPath: true };
  }
  const parsed = parseGitRemoteHostAndRepo(pushUrl);
  if (!parsed) {
    throw new Error(`Push remote "${remoteName}" (${pushUrl}) is not a recognized Git host URL`);
  }
  if (
    parsed.host !== params.expectedHost.toLowerCase() ||
    parsed.repo.toLowerCase() !== params.expectedRepo.toLowerCase()
  ) {
    throw new Error(
      `Push remote "${remoteName}" targets ${parsed.host}/${parsed.repo}, expected ${params.expectedHost}/${params.expectedRepo}; refusing push`,
    );
  }
  return { pushUrl, isLocalPath: false, protocol: parsed.protocol };
}

export function parseGitPushPorcelain(
  stdout: string,
  targetRef: string,
): { flag: string; summary: string } | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^([ =!*+-])\t([^\t]+)\t([^\t]+)(?:\t(.*))?$/.exec(rawLine);
    if (!match) continue;
    const [, flag, refPair, summary = ''] = match;
    if (refPair?.endsWith(`:${targetRef}`) || refPair === targetRef) {
      return { flag: flag!, summary: summary.trim() };
    }
  }
  return undefined;
}

export interface PushDetachedRepairHeadInput {
  checkoutPath: string;
  headBranch: string;
  expectedRemoteHeadSha?: string;
  expectedHost?: string;
  expectedRepo?: string;
  remoteName?: string;
  env?: Record<string, string>;
  credentialHost?: string;
  credentialToken?: string;
}

/**
 * Push a detached-HEAD repair commit to `refs/heads/<headBranch>` using `--porcelain` status
 * parsing, verified push remote/host binding, and atomic `--force-with-lease`.
 */
export async function pushDetachedRepairHead(
  input: PushDetachedRepairHeadInput,
): Promise<{ pushedSha: string; porcelainFlag: string }> {
  const remoteName = input.remoteName ?? 'origin';
  if (input.expectedHost && input.expectedRepo) {
    await verifyRepairPushRemote({
      checkoutPath: input.checkoutPath,
      remoteName,
      expectedHost: input.expectedHost,
      expectedRepo: input.expectedRepo,
    });
  }
  const targetRef = `refs/heads/${input.headBranch}`;
  const pushedSha = await runRepairGit(input.checkoutPath, ['rev-parse', 'HEAD']);
  const pushArgs = ['push', '--porcelain', remoteName, `HEAD:${targetRef}`];
  if (input.expectedRemoteHeadSha) {
    pushArgs.push(`--force-with-lease=${targetRef}:${input.expectedRemoteHeadSha}`);
  }
  const result = await runRepairGitResult(input.checkoutPath, pushArgs, {
    env: input.env,
    credentialHost: input.credentialHost ?? input.expectedHost,
    credentialToken: input.credentialToken,
  });
  const status = parseGitPushPorcelain(result.stdout, targetRef);
  if (status?.flag === '!') {
    throw new Error(
      `Remote branch ${input.headBranch} rejected push (${status.summary || 'rejected'}); refusing to overwrite concurrent commits`,
    );
  }
  if (result.exitCode !== 0 || !status || ![' ', '+', '*', '='].includes(status.flag)) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || `git push to ${targetRef} failed`,
    );
  }
  return { pushedSha, porcelainFlag: status.flag };
}

/** Stage and commit working-tree edits left by a sandboxed off-slot worker on detached HEAD. */
export async function commitRepairWorkingTreeDiff(params: {
  checkoutPath: string;
  prNumber: number;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
}): Promise<{ committed: boolean; headSha: string }> {
  const status = await runRepairGit(params.checkoutPath, ['status', '--porcelain']);
  if (!status) {
    const headSha = await runRepairGit(params.checkoutPath, ['rev-parse', 'HEAD']);
    return { committed: false, headSha };
  }
  await runRepairGit(params.checkoutPath, ['add', '-A']);
  const tierLabel = params.tier === 'tier-b' ? 'Tier B' : 'Tier A';
  await runRepairGit(
    params.checkoutPath,
    [
      '-c',
      'user.name=Farmslot PR Repair',
      '-c',
      'user.email=pr-repair@farmslot.local',
      'commit',
      '-m',
      `fix(pr-#${params.prNumber}): apply automated ${tierLabel} repair`,
    ],
    {
      env: {
        GIT_AUTHOR_NAME: 'Farmslot PR Repair',
        GIT_AUTHOR_EMAIL: 'pr-repair@farmslot.local',
        GIT_COMMITTER_NAME: 'Farmslot PR Repair',
        GIT_COMMITTER_EMAIL: 'pr-repair@farmslot.local',
      },
    },
  );
  const headSha = await runRepairGit(params.checkoutPath, ['rev-parse', 'HEAD']);
  return { committed: true, headSha };
}

export const isGatewayLocalMachine = (pool: { host?: string; machine: string }): boolean =>
  isLocal(pool.host, pool.machine) && !usesNodeLink(pool.machine);

export async function assertGatewayLocalRepairMachine(machine: string): Promise<void> {
  const pools = await loadPoolConfigs();
  const pool = pools.find((entry) => entry.machine === machine);
  if (!pool || !isGatewayLocalMachine(pool)) {
    throw new Error(
      `${machine}: off-slot Tier A/B repair is only supported on the gateway host (local); escalate to full-slot placement for remote machines`,
    );
  }
}

export async function resolveLocalRepairSourceRepo(
  project: string,
  machine: string,
  repoUrl: string,
  testResolver?: (project: string, machine: string) => Promise<string>,
): Promise<{ repoPath: string; skipFetch: boolean }> {
  if (testResolver) return { repoPath: await testResolver(project, machine), skipFetch: false };
  if (repoUrl && existsSync(repoUrl)) return { repoPath: repoUrl, skipFetch: true };
  const fleet = await loadFleetStatus();
  const projectSlot = fleet.slots.find(
    (slot) => slot.project === project && slot.machine === machine && slot.enabled !== false,
  );
  if (projectSlot) {
    const vars = await loadSlotVars(projectSlot.slot);
    if (vars.remoteRepo && existsSync(vars.remoteRepo))
      return { repoPath: vars.remoteRepo, skipFetch: false };
  }
  throw new Error(
    `No local git object store available for project "${project}" on machine "${machine}"`,
  );
}

export async function commitAndPushRepairChanges(params: {
  monitor: PRMonitor;
  checkoutPath: string;
  headBranch: string;
  expectedRemoteHeadSha: string;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  remoteName: string;
}): Promise<{ headSha: string; committed: boolean; pushedSha?: string; porcelainFlag?: string }> {
  const { monitor, checkoutPath, headBranch, expectedRemoteHeadSha, tier, remoteName } = params;
  const { committed, headSha } = await commitRepairWorkingTreeDiff({
    checkoutPath,
    prNumber: monitor.config.pr.number,
    tier,
  });
  if (headSha === expectedRemoteHeadSha) return { headSha, committed };
  const expectedHost = monitor.config.pr.host;
  const expectedRepo = monitor.observation?.repairAccess?.headRepository ?? monitor.config.pr.repo;
  const remoteCheck = await verifyRepairPushRemote({
    checkoutPath,
    remoteName,
    expectedHost,
    expectedRepo,
  });
  let env: Record<string, string> | undefined;
  let credentialToken: string | undefined;
  let credentialHost: string | undefined;
  if (!remoteCheck.isLocalPath && remoteCheck.protocol === 'https') {
    const binding = await runWithPrincipalOwner(monitor, () =>
      resolvePRSourceAccount(monitor.config.account, monitor.ownerId),
    );
    env = Object.fromEntries(
      Object.entries(ghCliEnvForAccount(process.env, binding)).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    credentialToken = binding.token;
    credentialHost = expectedHost;
  }
  const pushed = await pushDetachedRepairHead({
    checkoutPath,
    headBranch,
    expectedRemoteHeadSha,
    expectedHost,
    expectedRepo,
    remoteName,
    env,
    credentialHost,
    credentialToken,
  });
  return { headSha, committed, pushedSha: pushed.pushedSha, porcelainFlag: pushed.porcelainFlag };
}

export function runMatchesMonitoredPR(
  run: Run,
  monitorPr: MonitoredPRIdentity,
  originatingIds: ReadonlySet<string>,
  project: string | undefined,
  projectRepo: string | undefined,
): boolean {
  const targetKey = monitoredPRKey(monitorPr);
  const explicitKeys = new Set<string>();
  for (const pub of run.prPublications ?? []) explicitKeys.add(monitoredPRKey(pub.pr));
  if (run.prWork?.pr) explicitKeys.add(monitoredPRKey(run.prWork.pr));
  if (run.park?.detachedCiRepo && run.park.detachedCiPrNumber) {
    explicitKeys.add(
      monitoredPRKey({
        host: 'github.com',
        repo: run.park.detachedCiRepo,
        number: run.park.detachedCiPrNumber,
      }),
    );
  }
  for (const link of run.links ?? []) {
    const parsed = parseGitHubPullUrl(link.url);
    if (parsed)
      explicitKeys.add(
        monitoredPRKey({ host: 'github.com', repo: parsed.repo, number: parsed.number }),
      );
  }
  if (explicitKeys.size > 0) return explicitKeys.has(targetKey);
  if (originatingIds.has(run.id)) return true;
  return Boolean(
    project &&
    run.project === project &&
    run.prNumber === monitorPr.number &&
    projectRepo &&
    projectRepo.toLowerCase() === monitorPr.repo.toLowerCase(),
  );
}
