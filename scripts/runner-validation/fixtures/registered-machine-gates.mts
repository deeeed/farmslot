// Asks the gateway's own scheduler and process code about one member machine, on the proof's farm.
import type { SlotStatus } from '@farmslot/protocol';

const machine = process.argv[2];
const slotId = `${machine}-1`;
const gateway = '../../../services/gateway/src';
const { claimSlotStatusIf } = await import(`${gateway}/core/state.ts`);
const { pickedSlotIneligibility } = await import(`${gateway}/dispatch/slot-scoring/claims.ts`);
const { validateSlot } = await import(`${gateway}/dispatch/slot-scoring/validation.ts`);
const { admittedReviewWorkspacePool } = await import(`${gateway}/review-workspaces/pool.ts`);
const { loadPoolConfigs } = await import(`${gateway}/fleet/state.ts`);
const { loadSlotVars } = await import(`${gateway}/core/config.ts`);
const { execFileArgv } = await import(`${gateway}/core/exec.ts`);
const { terminalSshArgs } = await import(`${gateway}/core/ssh-options.ts`);

const answer = async (attempt: () => unknown): Promise<string> => {
  try {
    return `allowed: ${JSON.stringify(await attempt())}`;
  } catch (error) {
    return String(error);
  }
};
const pools = await loadPoolConfigs();
const slot = { slot: slotId, enabled: false, lifecycle: 'disabled', project: 'app' } as const;
const { sshTarget } = await loadSlotVars(slotId);
console.log(
  JSON.stringify({
    claim: await answer(() => claimSlotStatusIf(slotId, () => true, { lifecycle: 'busy' })),
    pickedSlot: String(pickedSlotIneligibility(slot, 'app')),
    validateSlot: String(validateSlot(slot satisfies Partial<SlotStatus>)),
    review: await answer(() => admittedReviewWorkspacePool(pools, machine, 'app')),
    ssh: await answer(() => execFileArgv(['ssh', sshTarget, 'true'])),
    terminal: await answer(() => terminalSshArgs(['-t', sshTarget])),
  }),
);
process.exit(0);
