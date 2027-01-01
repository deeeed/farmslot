// guarded-call.ts: the checks around every driver call of a lease. A locked Mac gets no call at all.
import {
  type ComputerUseBrokerRequest,
  computerUseCallRefusal,
  type ComputerUseEvidence,
  type ComputerUseStopReason,
  type ComputerUseTool,
} from '@farmslot/protocol';

import type { DriverReply } from './driver.js';
import { consoleLocked, focusChanges } from './host.js';

export interface GuardedLease {
  profile: { allowedTools: readonly ComputerUseTool[] };
  /** The focus-change count when the lease began; any later change ends the lease. */
  focusCount: string;
  evidence: Pick<ComputerUseEvidence, 'focusViolations' | 'teardown'>;
  ending?: Promise<boolean>;
}

export interface CallSteps {
  /** Tear the lease down. */
  end(reason: ComputerUseStopReason): Promise<boolean>;
  /** Quit an app the lease opened, which the node does without the driver. */
  quit(pid: number): Promise<DriverReply>;
  send(tool: ComputerUseTool, args: Record<string, unknown>): Promise<DriverReply>;
}

const macScreen = { consoleLocked, focusChanges };

async function endedReply(lease: GuardedLease): Promise<DriverReply> {
  await lease.ending;
  const { teardown } = lease.evidence;
  const reason = teardown === 'active' ? 'ended' : teardown.reason;
  return { ok: false, code: 'COMPUTER_USE_ENDED', message: `The lease ended: ${reason}.` };
}

/** Stop the lease when the screen is locked or a different app came to the front. */
async function screenRefusal(
  lease: GuardedLease,
  end: CallSteps['end'],
  screen: typeof macScreen,
): Promise<DriverReply | null> {
  if (lease.ending) return endedReply(lease);
  const [locked, focusCount] = await Promise.all([screen.consoleLocked(), screen.focusChanges()]);
  if (locked) {
    await end('screen-locked');
    return { ok: false, code: 'SCREEN_LOCKED', message: 'The Mac is locked; the lease was ended.' };
  }
  if (focusCount === lease.focusCount) return null;
  lease.evidence.focusViolations += 1;
  await end('focus-moved');
  return {
    ok: false,
    code: 'FOCUS_MOVED',
    message: 'Another app came to the front, so the lease was ended.',
  };
}

/** Send one call if the rules and the screen allow it; its answer counts only if they still do. */
export async function guardedCall(
  lease: GuardedLease,
  { tool, args }: Pick<Extract<ComputerUseBrokerRequest, { op: 'call' }>, 'tool' | 'args'>,
  steps: CallSteps,
  screen = macScreen,
): Promise<DriverReply> {
  const refusal = computerUseCallRefusal(tool, args, lease.profile.allowedTools);
  if (refusal) return { ok: false, ...refusal };
  const before = await screenRefusal(lease, steps.end, screen);
  if (before) return before;
  // The lease may have ended while the screen was read.
  if (lease.ending) return endedReply(lease);
  if (tool === 'kill_app') return steps.quit(Number(args.pid));
  let reply: DriverReply;
  try {
    reply = await steps.send(tool, args);
  } catch (error) {
    if (lease.ending) return endedReply(lease);
    await steps.end('driver-exited');
    return { ok: false, code: 'DRIVER_EXITED', message: (error as Error).message };
  }
  return (await screenRefusal(lease, steps.end, screen)) ?? reply;
}
