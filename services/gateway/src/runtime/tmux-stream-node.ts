// tmux-stream-node.ts — Direct node-link capture helpers loaded lazily by tmux-stream.ts

import { NodeLinkFailure } from '@farmslot/protocol';
import { currentProjectSources } from '@farmslot/slot-config';

import type { SlotVars } from '../core/config.js';
import { currentSlotCommandExecutor } from '../core/exec-scope.js';
import { readSlotRow } from '../core/state.js';
import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { execThroughNodeLink } from '../fleet/node-link-process.js';
import { forgetNodeLinkTmux, nodeLinkTmuxBinary } from '../fleet/node-link-tmux.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';

import { isUnknownNodeMethodError } from './terminal-scroll.js';

function captureSlotFence(row: Readonly<Record<string, unknown>> | null): string {
  return JSON.stringify([
    row?.slot_epoch,
    row?.current_run_id ?? null,
    row?.handoff_run_id ?? null,
    row?.cleanup_run_id ?? null,
  ]);
}

export async function capturePaneViaNode(
  vars: SlotVars,
  session: string,
  lines: number | undefined,
  linkedTmux: string | undefined,
): Promise<{ ok: boolean; lines: string[] } | undefined> {
  if (currentSlotCommandExecutor() || currentProjectSources() || !usesNodeLink(vars.machine)) {
    return undefined;
  }
  const node = getNode(vars.machine);
  if (!node || !node.observationAuthority?.()) return undefined;
  if (node.nodeLink?.ephemeralCapture === 1) {
    const tmux = linkedTmux ?? (await nodeLinkTmuxBinary(vars.machine));
    const argv = [tmux, 'capture-pane', '-t', session, '-p'];
    if (lines !== undefined) argv.push('-S', `-${lines}`);
    const result = await execThroughNodeLink(
      vars,
      argv,
      {
        timeout: 5000,
        noRetry: true,
        nodeLinkLane: 'control',
        nodeLinkMode: 'ephemeral',
      },
      'login',
    );
    if (result.spawnErrorCode === undefined) {
      return {
        ok: result.exitCode === 0,
        lines: result.exitCode === 0 ? result.stdout.split('\n') : [],
      };
    }
    // Tmux moved since the node reported it; fall back to the shell lookup path.
    forgetNodeLinkTmux(vars.machine);
    return undefined;
  }
  try {
    const expectedFence = captureSlotFence(await readSlotRow(vars.slotId));
    if (getNode(vars.machine) !== node || !node.observationAuthority?.()) {
      throw new NodeLinkFailure(
        'STALE_AUTHORITY',
        'Workspace or enrolled node changed before terminal capture.',
      );
    }
    const payload = (await sendNodeRequest(
      node,
      'tmux.capture',
      { session, lines: lines ?? 200 },
      { timeout: 5000, requireSameConnection: true },
    )) as { lines?: unknown };
    const currentFence = captureSlotFence(await readSlotRow(vars.slotId));
    if (
      getNode(vars.machine) !== node ||
      !node.observationAuthority?.() ||
      currentFence !== expectedFence
    ) {
      throw new NodeLinkFailure(
        'STALE_AUTHORITY',
        'Workspace or enrolled node changed during terminal capture.',
      );
    }
    if (Array.isArray(payload?.lines)) {
      const captured = payload.lines.filter((line): line is string => typeof line === 'string');
      return { ok: captured.length > 0, lines: captured };
    }
    return undefined;
  } catch (err) {
    // Older/minimal node fixtures that do not serve tmux.capture fall back to execOnSlot.
    if (
      isUnknownNodeMethodError(err) ||
      (err instanceof Error && 'code' in err && err.code === 'UNSUPPORTED_OPERATION')
    ) {
      return undefined;
    }
    throw err;
  }
}
