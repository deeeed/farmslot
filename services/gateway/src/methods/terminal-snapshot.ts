import type { TerminalSnapshotParams, TerminalSnapshotResult } from '@farmslot/protocol';
import { currentProjectSources } from '@farmslot/slot-config';

import { loadSlotVars, type SlotVars } from '../core/config.js';
import { currentSlotCommandExecutor } from '../core/exec-scope.js';
import { resolveTmuxSession } from '../core/tmux.js';
import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { nodeLinkTmuxBinary } from '../fleet/node-link-tmux.js';
import { capturePaneWithStatus, snapshot } from '../runtime/tmux-stream.js';
import {
  isWorkspaceTerminal,
  resolveWorkspaceTerminal,
  workspaceTerminalOperation,
} from '../runtime/workspace-terminal.js';

import { createLinkedSessionProbe, type ExecSlotArgv } from './terminal-linked.js';

export interface TerminalSnapshotDeps {
  execArgv: ExecSlotArgv;
  resolveTarget: typeof import('./terminal.js').resolveAgentOrBareTarget;
  isTargetReady: (
    slotId: string,
    target: string,
    session: string,
    linkedTmux?: string,
  ) => Promise<boolean>;
}

function canUseLinkedSnapshot(vars: SlotVars): boolean {
  return !currentSlotCommandExecutor() && !currentProjectSources() && usesNodeLink(vars.machine);
}

async function resolveSnapshotLinkedTmux(vars: SlotVars): Promise<string | undefined> {
  if (!canUseLinkedSnapshot(vars) || !getNode(vars.machine)) return undefined;
  try {
    return await nodeLinkTmuxBinary(vars.machine);
  } catch (err) {
    // Missing tmux or an unavailable binary lookup safely falls back to the shell snapshot path.
    console.warn(
      `[terminal] snapshot tmux lookup failed for ${vars.machine}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

export async function runTerminalSnapshot(
  params: TerminalSnapshotParams,
  deps: TerminalSnapshotDeps,
): Promise<TerminalSnapshotResult> {
  if (isWorkspaceTerminal(params)) {
    const { run } = await resolveWorkspaceTerminal(params);
    const lines = await workspaceTerminalOperation(run, 'snapshot', { lines: params.lines ?? 200 });
    return { slotId: '', lines, timestamp: Date.now() };
  }
  const linesCount = params.lines ?? 200;
  const vars = await loadSlotVars(params.slotId);
  const linked = canUseLinkedSnapshot(vars);
  const linkedTmux =
    linked && getNode(vars.machine)?.nodeLink?.ephemeralCapture === 1
      ? await resolveSnapshotLinkedTmux(vars)
      : undefined;
  if (!params.target?.trim()) {
    let usedResolveSession = false;
    const resolved = await deps.resolveTarget(params.slotId, params, {
      resolveSession: (_slotId, slotVars) => {
        usedResolveSession = true;
        return slotVars.session || params.slotId;
      },
    });
    if (resolved.target === resolved.session) {
      const direct = await capturePaneWithStatus(
        params.slotId,
        `=${resolved.session}:`,
        linesCount,
        { vars, linkedTmux },
      );
      if (direct.ok) {
        return {
          slotId: params.slotId,
          role: resolved.role,
          contextId: resolved.contextId,
          lines: direct.lines,
          timestamp: Date.now(),
        };
      }
      // Only walk alias candidates when resolveSession supplied the default session and the
      // capture did not fail due to an authority/owner change; otherwise stop immediately so a
      // successor owner's alias pane is never returned.
      let lines: string[] = [''];
      if (usedResolveSession && !direct.staleAuthority) {
        const fallbackSession = await resolveTmuxSession(params.slotId, vars, { strict: true });
        if (fallbackSession !== resolved.session) {
          lines = await snapshot(params.slotId, fallbackSession, linesCount, { vars, linkedTmux });
        }
      }
      return {
        slotId: params.slotId,
        role: resolved.role,
        contextId: resolved.contextId,
        lines,
        timestamp: Date.now(),
      };
    }
    const checkTmux = linkedTmux ?? (await resolveSnapshotLinkedTmux(vars));
    if (!(await deps.isTargetReady(params.slotId, resolved.target, resolved.session, checkTmux))) {
      return {
        slotId: params.slotId,
        role: resolved.role,
        contextId: resolved.contextId,
        lines: [],
        timestamp: Date.now(),
      };
    }
    const lines = await snapshot(params.slotId, resolved.target, linesCount, {
      vars,
      linkedTmux: checkTmux,
    });
    return {
      slotId: params.slotId,
      role: resolved.role,
      contextId: resolved.contextId,
      lines,
      timestamp: Date.now(),
    };
  }
  const linkedProbe = linked ? createLinkedSessionProbe(vars.machine, deps.execArgv) : undefined;
  const resolved = await deps.resolveTarget(
    params.slotId,
    params,
    linkedProbe ? { resolveSession: linkedProbe.resolveSession } : undefined,
  );
  const checkTmux = linkedTmux ?? (await resolveSnapshotLinkedTmux(vars));
  if (!(await deps.isTargetReady(params.slotId, resolved.target, resolved.session, checkTmux))) {
    return {
      slotId: params.slotId,
      role: resolved.role,
      contextId: resolved.contextId,
      lines: [],
      timestamp: Date.now(),
    };
  }
  const lines = await snapshot(params.slotId, resolved.target, linesCount, {
    vars,
    linkedTmux: checkTmux,
  });
  return {
    slotId: params.slotId,
    role: resolved.role,
    contextId: resolved.contextId,
    lines,
    timestamp: Date.now(),
  };
}
