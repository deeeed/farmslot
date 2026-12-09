import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isRecord, type Run } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import {
  slotFileExists,
  slotListDir,
  slotPrefetchFiles,
  slotReadFile,
  slotReadFileIfExists,
  slotRealpath,
} from '../core/slot-io.js';
import { readRetainedTaskReceipt } from '../run-completion/restore-task-artifacts.js';

export interface RetainedTaskCheckoutOptions {
  /** Refuse if a newer repin superseded this receipt's pin on the node. */
  requireActivePin?: boolean;
}

async function assertPinNotSuperseded(
  runId: string,
  slot: SlotVars,
  pin: string,
  taskDir: string,
): Promise<void> {
  const pinsRoot = path.posix.dirname(pin);
  const pinName = path.posix.basename(pin);
  const pinCanonical = await slotRealpath(slot, pin);
  const entries = (await slotListDir(slot, pinsRoot)).filter((entry) => entry !== pinName);
  const siblingFiles = entries.map((entry) => path.posix.join(pinsRoot, entry, 'provenance.json'));
  const prefetched = await slotPrefetchFiles(slot, siblingFiles);
  for (let i = 0; i < entries.length; i += 1) {
    const rawSibling = await slotReadFileIfExists(prefetched, siblingFiles[i]!);
    if (rawSibling === null) continue;
    let sibling: unknown;
    try {
      sibling = JSON.parse(rawSibling);
    } catch {
      continue;
    }
    if (
      isRecord(sibling) &&
      typeof sibling.previousPin === 'string' &&
      sibling.taskDir === taskDir &&
      (sibling.previousPin === pin || sibling.previousPin === pinCanonical)
    ) {
      throw new Error(
        `Run ${runId} task pin ${pin} was superseded by repin ${path.posix.join(pinsRoot, entries[i]!)}; cannot restore stale gateway mirror.`,
      );
    }
  }
}

/** Admission only. Prepare still verifies the complete retained task and tooling. */
export async function assertRetainedTaskCheckout(
  run: Run,
  slot: SlotVars,
  workerTaskDir: string,
  options?: RetainedTaskCheckoutOptions,
): Promise<void> {
  const raw = await readRetainedTaskReceipt(run);
  // Legacy and pending tasks have no producer-owned execution receipt.
  if (raw === null) return;
  const receipt: unknown = JSON.parse(raw);
  if (!isRecord(receipt) || typeof receipt.pin !== 'string')
    throw new Error(`Run ${run.id} has an invalid task execution receipt.`);
  const authority: unknown = JSON.parse(
    await slotReadFile(slot, path.posix.join(receipt.pin, 'provenance.json')),
  );
  if (
    !isRecord(authority) ||
    typeof authority.taskDir !== 'string' ||
    !isDeepStrictEqual(authority.receipt, receipt)
  )
    throw new Error(`Run ${run.id} task receipt differs from its producer-owned pin.`);

  // The task may have been cleaned. Resolve its nearest surviving ancestor so
  // checkout symlinks still compare against the producer's recorded real path.
  let ancestor = workerTaskDir;
  const missing: string[] = [];
  while (!(await slotFileExists(slot, ancestor))) {
    const parent = path.posix.dirname(ancestor);
    if (parent === ancestor) throw new Error(`Cannot resolve task checkout ${workerTaskDir}`);
    missing.unshift(path.posix.basename(ancestor));
    ancestor = parent;
  }
  const target = path.posix.join(await slotRealpath(slot, ancestor), ...missing);
  if (authority.taskDir !== target)
    throw new Error(
      `Run ${run.id} has an initialized task bound to ${authority.taskDir}; it can only be re-activated on that checkout.`,
    );
  if (options?.requireActivePin) {
    await assertPinNotSuperseded(run.id, slot, receipt.pin, authority.taskDir);
  }
}
