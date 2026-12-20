// Where a per-run Skills override is resolved (the gateway host) and consumed (the slot's host).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { SlotPrepareParams } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { reportedFarmPaths } from '@farmslot/slot-config';

import {
  bundleDigest,
  type SkillsSnapshotNodeRequest,
  type SkillsSnapshotNodeResult,
} from '../../../../scripts/lib/skills-snapshot-node.mjs';
import { loadSlotVars, type SlotVars } from '../core/config.js';
import { execFileArgv, isLocal } from '../core/exec.js';
import { slotWriteFileBuffer } from '../core/slot-io.js';
import { farmPathsForSlot } from '../fleet/farm-paths.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { registerHostOperations, withHostOperation } from '../observability/performance.js';

import { loadNodeProgram, runNodeProgram } from './node-program.js';
import { readGatewayPools, supportEnv } from './pool-env.js';
import {
  assertSkillsOverrideDisjointFromSlotRepo,
  resolveSkillsSourceOverride,
  type RunSkillsSourceOverride,
  type SkillsSourceOverride,
  verifyResolvedSkillsSourceOverride,
} from './skills-source-override.js';

const deliverOperation = 'skillsSourceOverride.deliver';
registerHostOperations([deliverOperation]);

const NODE_TIMEOUT_MS = 120_000;
const snapshotProgram = loadNodeProgram(
  new URL('../../../../scripts/lib/skills-snapshot-node.mjs', import.meta.url),
);

/** Node I/O the delivery runs through; injectable so tests can use a second cache as the node. */
export interface SkillsSnapshotNodeIo {
  run: (slot: SlotVars, request: SkillsSnapshotNodeRequest) => Promise<SkillsSnapshotNodeResult>;
  upload: (slot: SlotVars, remotePath: string, archive: Buffer) => Promise<void>;
}

const nodeIo: SkillsSnapshotNodeIo = {
  run: (slot, request) =>
    runNodeProgram(slot, snapshotProgram, request, { timeout: NODE_TIMEOUT_MS }),
  upload: (slot, remotePath, archive) =>
    slotWriteFileBuffer(slot, remotePath, archive, {
      label: 'Skills snapshot',
      slotId: slot.slotId,
      mode: 0o600,
    }),
};

/**
 * A slot on the gateway host must not overlap the gateway's snapshot. A remote slot reads a copy on
 * its own node, where `materializeSkillsOverrideOnSlot` checks the overlap against real paths.
 */
export async function assertSkillsOverrideDisjointFromSlot(
  slot: Pick<SlotVars, 'host' | 'machine' | 'remoteRepo'>,
  override: Pick<RunSkillsSourceOverride, 'resolvedPath'>,
): Promise<void> {
  if (isLocal(slot.host, slot.machine))
    await assertSkillsOverrideDisjointFromSlotRepo(slot.remoteRepo, override);
}

/** Re-verify a run's binding on the gateway before a slot is claimed for or written with it. */
export async function verifySkillsOverrideForSlot(
  slot: Pick<SlotVars, 'host' | 'machine' | 'remoteRepo'>,
  override: RunSkillsSourceOverride,
): Promise<RunSkillsSourceOverride> {
  await assertSkillsOverrideDisjointFromSlot(slot, override);
  return verifyResolvedSkillsSourceOverride(override);
}

async function archiveBundle(bundleDir: string): Promise<Buffer> {
  // A private directory: the archive holds files the snapshot keeps owner-only.
  const directory = await mkdtemp(path.join(os.tmpdir(), 'farmslot-skills-'));
  const archive = path.join(directory, 'bundle.tgz');
  try {
    const result = await execFileArgv(
      ['tar', '--no-xattrs', '-czf', archive, '-C', bundleDir, '.'],
      // macOS tar otherwise adds AppleDouble entries the bundle does not have.
      { timeout: NODE_TIMEOUT_MS, env: { ...process.env, COPYFILE_DISABLE: '1' } },
    );
    if (result.exitCode !== 0)
      throw new Error(`Skills snapshot archive failed: ${result.stderr.trim()}`);
    return await readFile(archive);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The node's own cache root, or a directory beside its support bundles before it reports one. */
function nodeCacheRoot(slot: SlotVars): string {
  return (
    reportedFarmPaths(slot.machine)?.state.cache ??
    path.posix.join(path.posix.dirname(farmPathsForSlot(slot).code.support), '.farm-cache')
  );
}

const deliveries = new Map<string, Promise<unknown>>();

/**
 * The override as the slot's host reads it. A remote slot gets the gateway's verified bundle copied
 * to its node, published by one rename and re-verified there (digest, receipt, read-only modes,
 * disjoint from the slot checkout) on every call. The run record keeps the gateway path.
 */
export async function materializeSkillsOverrideOnSlot(
  slot: SlotVars,
  override: RunSkillsSourceOverride,
  io: SkillsSnapshotNodeIo = nodeIo,
): Promise<RunSkillsSourceOverride> {
  const verified = await verifySkillsOverrideForSlot(slot, override);
  if (isLocal(slot.host, slot.machine)) return verified;
  return withHostOperation(deliverOperation, async () => {
    const bundleDir = path.dirname(verified.resolvedPath);
    const digest = await bundleDigest(bundleDir);
    const request = {
      cacheRoot: nodeCacheRoot(slot),
      // Gateways can hold different Git objects or receipts for one binding; each gets its own copy.
      name: `${path.basename(bundleDir)}-${digest.slice(0, 16)}`,
      bundleDigest: digest,
      digest: verified.digest,
      resolvedSha: verified.resolvedSha,
      slotRepo: slot.remoteRepo,
    };
    const inspect = () => io.run(slot, { ...request, action: 'inspect' });
    const deliver = async (archive: string) => {
      try {
        await io.upload(slot, archive, await archiveBundle(bundleDir));
        await io.run(slot, { ...request, action: 'publish', archive });
      } catch (error) {
        const [cleanup] = await Promise.allSettled([
          io.run(slot, { ...request, action: 'discard', archive }),
        ]);
        if (cleanup.status === 'rejected')
          throw new AggregateError(
            [error, cleanup.reason],
            `Skills snapshot delivery to ${slot.machine} and its cleanup failed: ${String(error)}`,
            { cause: error },
          );
        throw error;
      }
    };
    let found = await inspect();
    if (found.state === 'missing') {
      if (!found.archive) throw new Error(`Node ${slot.machine} returned no Skills archive path.`);
      // Slots of one node share the copy, so concurrent prepares send it once.
      const key = `${slot.machine}\0${request.cacheRoot}\0${request.name}`;
      const { archive } = found;
      const delivery =
        deliveries.get(key) ?? deliver(archive).finally(() => deliveries.delete(key));
      deliveries.set(key, delivery);
      await delivery;
      found = await inspect();
    }
    if (found.state !== 'valid')
      throw new Error(
        `Skills snapshot ${request.name} is missing on ${slot.machine} after delivery.`,
      );
    return { ...verified, resolvedPath: found.checkoutPath };
  });
}

/** The override as the slot's host reads it; a prepare that runs no hooks needs no node copy. */
export async function deliverSkillsOverrideForPrepare(
  params: Pick<SlotPrepareParams, 'bindRunId' | 'bindOnly'>,
  vars: SlotVars,
  override: RunSkillsSourceOverride | undefined,
): Promise<RunSkillsSourceOverride | undefined> {
  if (!override || !vars.slotEnabled || (params.bindRunId && params.bindOnly)) return override;
  return materializeSkillsOverrideOnSlot(vars, override);
}

/** Distinct `METAMASK_SKILLS_DIR` values of the project's eligible slots on the gateway host. */
export async function eligibleLocalSkillsDirs(
  project: string,
  allowedSlots?: readonly string[],
): Promise<string[]> {
  const allowed = allowedSlots?.length ? new Set(allowedSlots) : null;
  const dirs = new Set<string>();
  for (const pool of await loadPoolConfigs(currentFarmPaths('gateway').pool)) {
    if (!isLocal(pool.host, pool.machine)) continue;
    const slot = (pool.slots ?? []).find(
      ({ id, project: slotProject }) =>
        (slotProject ?? pool.project) === project && (!allowed || allowed.has(id)),
    );
    if (!slot) continue;
    const { machineEnv } = await loadSlotVars(slot.id);
    const dir = machineEnv?.METAMASK_SKILLS_DIR?.trim() || process.env.METAMASK_SKILLS_DIR?.trim();
    if (dir) dirs.add(dir);
  }
  return [...dirs];
}

/**
 * Resolve a requested override on the gateway host. A `ref` resolves in the gateway's own Skills
 * checkout: the local slot's, else the eligible local slots', else the gateway host's pool setting.
 * Shared by run creation, prepare and eval trial admission so all bind the same base checkout.
 */
export async function resolveSkillsSourceOverrideForPlacement(
  input: SkillsSourceOverride,
  placement: { project: string; allowedSlots?: readonly string[]; slotVars?: SlotVars },
): Promise<RunSkillsSourceOverride> {
  const { slotVars } = placement;
  if (input.path) {
    if (slotVars)
      await assertSkillsOverrideDisjointFromSlot(slotVars, { resolvedPath: input.path });
    return resolveSkillsSourceOverride(input);
  }
  const localSlot = slotVars && isLocal(slotVars.host, slotVars.machine);
  let baseSkillsDir = localSlot ? slotVars.machineEnv?.METAMASK_SKILLS_DIR : undefined;
  if (!slotVars) {
    const dirs = await eligibleLocalSkillsDirs(placement.project, placement.allowedSlots);
    if (dirs.length > 1) {
      throw new Error(
        `Eligible local pools for project "${placement.project}" configure conflicting METAMASK_SKILLS_DIR values (${dirs.join(', ')}); pass an explicit slotId or skillsSourceOverride.path.`,
      );
    }
    baseSkillsDir = dirs[0];
  }
  baseSkillsDir ??= supportEnv({
    readPools: readGatewayPools,
    env: () => process.env,
  }).METAMASK_SKILLS_DIR;
  return resolveSkillsSourceOverride(input, { baseSkillsDir });
}
