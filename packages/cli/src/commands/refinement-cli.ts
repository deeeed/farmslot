// Shared `roadmap refine` / `backlog refine` options and output: Farmslot Chat or tmux.
import {
  isSessionTransport,
  type RefinementSessionTransportStatus,
  type RefinementTransportResult,
} from '@farmslot/protocol';

export interface RefineCliOptions {
  runner?: string;
  model?: string;
  runnerCommand?: string;
  safetyTier?: string;
  transport?: string;
  launch?: boolean;
}

export const REFINE_TRANSPORT_OPTION = [
  '--transport <name>',
  'native (Farmslot Chat) or tmux; defaults to the gateway session setting',
] as const;
export const REFINE_LAUNCH_OPTION = [
  '--launch',
  'Create or reopen the refinement session (Farmslot Chat or tmux)',
] as const;

/** The refine RPC params the CLI sends (testable without Commander). */
export function refineRpcParams(opts: RefineCliOptions): Record<string, unknown> {
  if (opts.transport !== undefined && !isSessionTransport(opts.transport))
    throw new Error('--transport must be native or tmux');
  return {
    ...(opts.runner ? { runner: opts.runner } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.runnerCommand ? { runnerCommand: opts.runnerCommand } : {}),
    ...(opts.safetyTier?.trim() ? { safetyTier: opts.safetyTier.trim() } : {}),
    ...(opts.transport ? { transport: opts.transport } : {}),
    ...(opts.launch ? { launch: true } : {}),
  };
}

function sessionLine(result: RefinementSessionTransportStatus & { attachCommand: string }): string {
  if (result.transport !== 'native') return `attach: ${result.attachCommand}`;
  return result.nativeSession
    ? `chat: farmslot chat read ${result.nativeSession.sessionId}`
    : 'chat: rerun with --launch to start the Farmslot Chat session';
}

/** Structured human lines for refine output. */
export function describeRefineOutput(
  result: RefinementTransportResult & {
    launched: boolean;
    attachedExisting?: boolean;
    promptPath: string;
    attachCommand: string;
  },
): { verb: 'Launched' | 'Reopened' | 'Prepared'; promptLine: string; attachLine: string } {
  return {
    verb: result.launched ? 'Launched' : result.attachedExisting ? 'Reopened' : 'Prepared',
    promptLine: `prompt: ${result.promptPath}`,
    attachLine: sessionLine(result),
  };
}

/** One status line and one way in for `refinement-session`. */
export function describeRefinementSession(
  result: RefinementSessionTransportStatus & {
    exists: boolean;
    tmuxSession: string;
    attachCommand: string;
  },
): { running: boolean; label: string; attachLine: string } {
  return {
    running: result.exists,
    label:
      result.transport === 'native' && result.nativeSession
        ? `Farmslot Chat ${result.nativeSession.sessionId}`
        : result.tmuxSession,
    attachLine: sessionLine(result),
  };
}
