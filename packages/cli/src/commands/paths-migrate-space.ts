/** Free space each volume needs before an apply or a rollback changes anything. */
import { statfs } from 'node:fs/promises';
import path from 'node:path';

import { availableBytes, existingParent, info } from './paths-migrate-io.js';
import { journalLines } from './paths-migrate-journal.js';
import type { MigrationPlan, MigrationStep, MoveStep } from './paths-migrate-plan.js';

interface Need {
  directory: string;
  /** Kept until the migration ends. */
  bytes: number;
  /** The largest rewrite held beside the file it replaces; only one exists at a time. */
  temporary: number;
}
type Charge = (file: string, bytes: number, temporary?: number) => Promise<void>;

async function chargeApply(plan: MigrationPlan, step: MigrationStep, charge: Charge) {
  if (step.status === 'done') return;
  if (step.kind === 'move') {
    if (step.method === 'copy' && !(await info(step.target))) await charge(step.target, step.bytes);
  } else if (step.kind === 'write') {
    await charge(step.target, step.after.bytes);
    if (!step.backup) await charge(plan.journal, step.before?.bytes ?? 0);
  }
}
/**
 * What copying the tree back allocates. Each entry fills whole blocks, which dominates in trees of
 * small files. Files an interrupted copy or unlink left in place are overwritten, not added.
 */
async function copyBackBytes(step: MoveStep): Promise<number> {
  const { bsize } = await statfs(await existingParent(step.source));
  const allocated = (bytes: number) => Math.max(1, Math.ceil(bytes / bsize)) * bsize;
  const partial = await info(step.source);
  let total = 0;
  for (const [relative, entry] of Object.entries(step.expected)) {
    const present = partial && (await info(path.join(step.source, relative)));
    total += Math.max(0, allocated(entry.bytes) - (present ? allocated(present.size) : 0));
  }
  return total;
}
async function chargeRollback(step: MigrationStep, charge: Charge) {
  // The steps rollback skips: never started, or already undone.
  if (!step.status || step.status === 'undone') return;
  if (step.kind === 'move') {
    if (
      step.method === 'copy' &&
      step.rollbackPhase !== 'copy-verified' &&
      (await info(step.target))
    )
      await charge(step.source, await copyBackBytes(step));
  } else if (step.kind === 'write' && step.backup && step.before) {
    const { bytes } = step.before;
    await charge(step.target, Math.max(0, bytes - step.after.bytes), bytes);
  }
}
export async function assertFreeSpace(
  plan: MigrationPlan,
  mode: 'apply' | 'rollback',
  available: (directory: string) => Promise<number> = availableBytes,
): Promise<void> {
  const required = new Map<string, Need>();
  const charge: Charge = async (file, bytes, temporary = 0) => {
    const directory = await existingParent(path.dirname(file));
    const device = String((await info(directory))!.dev);
    const prior = required.get(device);
    required.set(device, {
      directory,
      bytes: (prior?.bytes ?? 0) + bytes,
      temporary: Math.max(prior?.temporary ?? 0, temporary),
    });
  };
  // Atomic journal replacement briefly holds both generations on the home volume.
  let journalSize = plan.steps.length * 1024;
  for (const line of journalLines(plan)) journalSize += 2 * Buffer.byteLength(line);
  await charge(plan.journal, journalSize);
  for (const step of plan.steps)
    if (mode === 'rollback') await chargeRollback(step, charge);
    else await chargeApply(plan, step, charge);
  for (const { directory, bytes, temporary } of required.values()) {
    const need = bytes + temporary;
    if ((await available(directory)) < need)
      throw new Error(`Insufficient free space for migration on ${directory}: need ${need} bytes`);
  }
}
