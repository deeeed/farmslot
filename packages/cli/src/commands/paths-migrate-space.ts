/** Free space each volume needs before an apply or a rollback changes anything. */
import path from 'node:path';

import { availableBytes, existingParent, info } from './paths-migrate-io.js';
import { journalLines } from './paths-migrate-journal.js';
import type { MigrationPlan, MigrationStep, MoveStep } from './paths-migrate-plan.js';

type Charge = (file: string, bytes: number) => Promise<void>;

async function chargeApply(plan: MigrationPlan, step: MigrationStep, charge: Charge) {
  if (step.status === 'done') return;
  if (step.kind === 'move') {
    if (step.method === 'copy' && !(await info(step.target))) await charge(step.target, step.bytes);
  } else if (step.kind === 'write') {
    await charge(step.target, step.after.bytes);
    if (!step.backup) await charge(plan.journal, step.before?.bytes ?? 0);
  }
}
/** An interrupted copy or unlink leaves part of the source; copying back overwrites those files. */
async function missingSourceBytes(step: MoveStep): Promise<number> {
  if (!(await info(step.source))) return step.bytes;
  let missing = 0;
  for (const [relative, entry] of Object.entries(step.expected)) {
    const present = (await info(path.join(step.source, relative)))?.size ?? 0;
    if (entry.kind === 'file') missing += Math.max(0, entry.bytes - present);
  }
  return missing;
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
      await charge(step.source, await missingSourceBytes(step));
  } else if (step.kind === 'write' && step.backup)
    await charge(step.target, step.before?.bytes ?? 0);
}
export async function assertFreeSpace(
  plan: MigrationPlan,
  mode: 'apply' | 'rollback',
  available: (directory: string) => Promise<number> = availableBytes,
): Promise<void> {
  const required = new Map<string, { directory: string; bytes: number }>();
  const charge: Charge = async (file, bytes) => {
    const directory = await existingParent(path.dirname(file));
    const device = String((await info(directory))!.dev);
    const prior = required.get(device);
    required.set(device, { directory, bytes: (prior?.bytes ?? 0) + bytes });
  };
  // Atomic journal replacement briefly holds both generations on the home volume.
  let journalSize = plan.steps.length * 1024;
  for (const line of journalLines(plan)) journalSize += 2 * Buffer.byteLength(line);
  await charge(plan.journal, journalSize);
  for (const step of plan.steps)
    if (mode === 'rollback') await chargeRollback(step, charge);
    else await chargeApply(plan, step, charge);
  for (const { directory, bytes } of required.values())
    if ((await available(directory)) < bytes)
      throw new Error(`Insufficient free space for migration on ${directory}: need ${bytes} bytes`);
}
