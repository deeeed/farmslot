import path from 'node:path';

import { DEFAULT_TASK_DIR, type SlotSharedDevice } from '@farmslot/protocol';
import { LINK_ONLY_USER } from '@farmslot/protocol/node/slot-by-repo';

import { farmslotRoot } from '../repo-root.js';

import { assertIsolationClassFloor, parseIsolationPolicies } from './isolation-policy.js';
import { isMissingProjectConfigError, resolveRemoteRepo } from './paths.js';
import { resolveSlot } from './pool-loader.js';
import type { RawPoolSlot, SlotPools, SlotVars, TaskPaths } from './pool-types.js';
import {
  assertFetchCompatibleCdpPort,
  effectiveSlotMode,
  validateMachineEnv,
  validateSlotOverrides,
} from './pool-validation.js';
import { normalizeSlotTaskRel, resolveProjectTaskDirName } from './project-fields.js';
import { loadProjectVars } from './project-loader.js';

const warnedPackDomain = new Set<string>();

// The pack's `default_domain` is the last domain fallback (after slot and pool), so a
// pack whose work is one domain freezes that domain without every caller passing it.
// Any project load failure leaves it unset instead of failing slot resolution: release,
// cleanup, attach and fleet probes must keep working on a pack whose project.json is
// missing or invalid, and every domain-dependent path loads the project itself and
// fails there with the real error.
async function packDefaultDomain(projectName: string): Promise<string | undefined> {
  if (!projectName) return undefined;
  try {
    return (await loadProjectVars(projectName)).projectJson.default_domain;
  } catch (error) {
    // A missing pack is normal here; anything else silently drops the pack domain, so
    // say so once per pack and reason.
    const message = error instanceof Error ? error.message : String(error);
    if (
      !isMissingProjectConfigError(error) &&
      !warnedPackDomain.has(`${projectName}\0${message}`)
    ) {
      warnedPackDomain.add(`${projectName}\0${message}`);
      console.warn(`[slot-config] ${projectName}: default_domain unavailable (${message})`);
    }
    return undefined;
  }
}

function resolveSlotRemoteRepo(
  repo: string,
  osType: string,
  sshUser: string,
  host: string,
  slotId: string,
): string {
  if (repo === '.' || repo.startsWith('./') || repo.startsWith('../')) {
    if (host === 'localhost' || host === '127.0.0.1') {
      return path.resolve(farmslotRoot(), repo);
    }
    throw new Error(
      `Relative repo path '${repo}' is only valid for localhost slots (slot ${slotId})`,
    );
  }
  if (repo.startsWith('~') && sshUser === LINK_ONLY_USER)
    throw new Error(
      `Repo path '${repo}' of slot ${slotId} needs 'ssh_user' in its pool, or an absolute path`,
    );
  return resolveRemoteRepo(repo, osType, sshUser);
}

function flattenSlotResourceVars(
  slot: RawPoolSlot,
  platform: string,
  slotId: string,
): Record<string, string> {
  const resourceVars: Record<string, string> = {};
  for (const instance of Object.values(slot.resources ?? {})) {
    for (const [field, value] of Object.entries(instance)) {
      if (field in resourceVars) {
        throw new Error(`Duplicate resource field '${field}' in slot ${slotId}`);
      }
      const text = String(value);
      // Resource values are substituted verbatim into hooks, task files, and
      // dispatch prompts — a {{...}} token here would ship raw to a worker.
      if (/\{\{[^{}\n]+\}\}/.test(text)) {
        throw new Error(
          `Resource field '${field}' in slot ${slotId} must not contain template placeholders: ${text}`,
        );
      }
      resourceVars[field] = text;
    }
  }
  if (resourceVars.cdp_port) {
    assertFetchCompatibleCdpPort(slotId, resourceVars.cdp_port);
  }
  // Auto-inject
  resourceVars.platform = platform;
  resourceVars.slot_id = slotId;
  if (slot.app && !resourceVars.app) {
    resourceVars.app = slot.app;
  }
  return resourceVars;
}

/**
 * A slot that borrows a shared device must name an isolation policy its
 * project defines, and that policy must meet the device class floor. Unlike
 * the pack default domain, a failure here refuses the slot: sharing without a
 * proven isolation policy is exactly what Part B exists to prevent.
 */
async function assertSharedIsolationPolicies(
  projectName: string,
  sharedDevices: readonly SlotSharedDevice[],
): Promise<void> {
  if (sharedDevices.length === 0) return;
  const { projectJson } = await loadProjectVars(projectName);
  const policies = parseIsolationPolicies(projectJson.isolation_policies, projectName);
  for (const device of sharedDevices) {
    const policy = policies[device.isolation];
    if (!policy) {
      throw new Error(
        `shared resource '${device.sharedId}' names isolation policy '${device.isolation}', which project '${projectName}' does not define`,
      );
    }
    assertIsolationClassFloor(policy, device.deviceClass);
  }
}

/** `pools`: one readSlotPools() shared by the lookups of one operation; read now when omitted. */
export async function loadSlotVars(slotId: string, pools?: SlotPools): Promise<SlotVars> {
  const { pool, slot, sharedDevices } = await resolveSlot(slotId, pools);
  const machine = pool.machine;
  const platform = slot.platform || pool.platform;
  const host = pool.host;
  const sshUser = pool.ssh_user;
  const osType = pool.os || 'linux';
  const slotMode = effectiveSlotMode(slot);
  const remoteRepo = resolveSlotRemoteRepo(slot.repo, osType, sshUser, host, slotId);
  const projectName = slot.project || pool.project || '';
  const machineEnv = validateMachineEnv(pool.env, machine);
  const resourceVars = flattenSlotResourceVars(slot, platform, slotId);
  const { fixtureOverrides, templateVars } = validateSlotOverrides(slot, machine);
  await assertSharedIsolationPolicies(projectName, sharedDevices);

  return {
    slotId,
    machine,
    platform,
    host,
    sshUser,
    osType,
    claudePath: pool.claude_path || '',
    codexPath: pool.codex_path || '',
    opencodePath: pool.opencode_path || '',
    cursorPath: pool.cursor_path || '',
    grokPath: pool.grok_path || '',
    piPath: pool.pi_path || '',
    antigravityPath: pool.antigravity_path || '',
    dispatchCmd: pool.dispatch_cmd || '',
    recycleCmd: pool.recycle_cmd || '',
    repo: slot.repo,
    session: slot.session,
    slotMode,
    slotEnabled: slotMode !== 'disabled',
    sshTarget: `${sshUser}@${host}`,
    remoteRepo,
    projectName,
    domain: slot.domain ?? pool.domain ?? (await packDefaultDomain(projectName)),
    machineEnv,
    resourceVars,
    ...(fixtureOverrides ? { fixtureOverrides } : {}),
    ...(templateVars ? { templateVars } : {}),
    ...(sharedDevices.length ? { sharedDevices } : {}),
  };
}

// ─── Resolve task directory paths for a slot ───

async function resolveSlotTaskDirName(projectName: string): Promise<string> {
  try {
    const pv = await loadProjectVars(projectName);
    return resolveProjectTaskDirName(pv.projectJson);
  } catch {
    // Fall back to DEFAULT_TASK_DIR when project config is missing or unreadable,
    // so slot task-path resolution remains usable without a loaded project pack.
    return DEFAULT_TASK_DIR;
  }
}

export async function resolveTaskPaths(slotId: string, taskFile: string): Promise<TaskPaths> {
  const vars = await loadSlotVars(slotId);
  const taskDirName = await resolveSlotTaskDirName(vars.projectName);
  const rel = normalizeSlotTaskRel(taskFile, taskDirName);
  const taskDir = path.join(vars.remoteRepo, taskDirName, rel);
  return {
    vars,
    taskDirName,
    taskDir,
    taskMdPath: path.join(taskDir, 'TASK.md'),
    signalPath: path.join(taskDir, 'SIGNAL.json'),
  };
}
