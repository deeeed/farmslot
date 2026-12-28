/**
 * Spending a banked limit reset. One attempt runs per account at a time, whichever machine asks, and
 * a retry always repeats the first attempt's idempotency key. Cooling ends only on a new sample.
 */
import {
  ACCOUNT_REF_PATTERN,
  canonicalAccountIdentity,
  isResetCreditId,
  type NativeAccountResetResult,
  type Principal,
  type ProviderAccountSeatParams,
  type ProviderAccountsResetOptionsResult,
  type ProviderAccountsUseResetParams,
  type ProviderAccountsUseResetResult,
  quotaAvailable,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { loadFleetStatus } from '../fleet/state.js';
import { hostRecordAccountSuccess } from '../runners/provider-account-host.js';
import {
  type ResetAccount,
  type ResetAttemptLine,
  resetJournal,
  sameAccount,
} from '../runners/reset-journal.js';
import {
  observeSeat,
  resetSupport,
  type SeatBinding,
  seatBindings,
  type SlotVars,
  useSeatReset,
} from '../runners/runner-seat-probe.js';
import { clearAccountExhaustion } from '../runners/usage-exhaustion-ledger.js';

import {
  dropAccountCooling,
  providerAccountsSnapshot,
  resampleProviderAccounts,
  retainedAccountSnapshots,
} from './provider-accounts.js';

interface ResolvedSeat extends ResetAccount {
  vars: SlotVars;
  binding: SeatBinding;
  runner: string;
  /** What the host must still report when it spends the credit. */
  identity: string;
  emailIdentity: string | null;
}

const REFUSALS: Record<
  Extract<NativeAccountResetResult, { status: 'refused' }>['reason'],
  [string, string]
> = {
  'identity-changed': [
    'ACCOUNT_CHANGED',
    'This machine is signed in to another account now. Nothing was used.',
  ],
  unsupported: [
    'RESET_UNSUPPORTED',
    'The runner on this machine cannot use resets. Update it. Nothing was used.',
  ],
  unavailable: ['RESET_UNAVAILABLE', 'The account could not be read. Nothing was used.'],
};

function invalid(message: string): GatewayMethodError {
  return new GatewayMethodError('INVALID_PARAMS', message);
}

function seatParams(value: unknown): ProviderAccountSeatParams {
  const params = (value ?? {}) as Record<string, unknown>;
  const text = (key: string) => {
    const field = params[key];
    if (typeof field !== 'string' || !field.trim() || field.length > 128)
      throw invalid(`${key} is required`);
    return field;
  };
  const accountRef = text('accountRef');
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) throw invalid('accountRef is not a reference');
  return { machine: text('machine'), runner: text('runner'), profile: text('profile'), accountRef };
}

function useResetParams(value: unknown): ProviderAccountsUseResetParams {
  const { creditId, requestId } = (value ?? {}) as Record<string, unknown>;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(requestId))
    throw invalid('requestId must be a UUID');
  if (creditId !== undefined && !isResetCreditId(creditId)) throw invalid('creditId is invalid');
  return { ...seatParams(value), requestId, ...(creditId ? { creditId } : {}) };
}

async function machineVars(machine: string): Promise<SlotVars> {
  const { slots } = await loadFleetStatus(false, true);
  const slot = slots.find((entry) => entry.machine === machine);
  if (!slot) throw invalid(`Unknown machine: ${machine}`);
  return loadSlotVars(slot.slot);
}

/** The seat as last sampled, if it still holds the account the operator saw. */
async function resolveSeat(params: ProviderAccountSeatParams): Promise<ResolvedSeat> {
  const { machine, runner, profile, accountRef } = params;
  const vars = await machineVars(machine);
  const support = resetSupport(vars, runner);
  if (support === 'node-outdated')
    throw new GatewayMethodError('NODE_UPDATE_REQUIRED', 'Update this node to use resets');
  if (!support)
    throw new GatewayMethodError('RESET_UNSUPPORTED', `${runner} on ${machine} has no resets`);
  const { machines } = await providerAccountsSnapshot(
    { machines: [machine] },
    { legacyInterest: false },
  );
  const seat = machines[0]?.runners
    .find((row) => row.runner === runner)
    ?.seats?.find((row) => row.seat?.profile === profile);
  const binding = (await seatBindings(vars, runner)).find((entry) => entry.label === profile);
  if (!seat?.accountIdentity || !binding || seat.accountRef !== accountRef)
    throw new GatewayMethodError(...REFUSALS['identity-changed'], {
      userAction: 'refresh the accounts and try again',
    });
  return {
    vars,
    binding,
    runner,
    identity: seat.accountIdentity,
    emailIdentity: canonicalAccountIdentity(runner, { email: seat.accountEmail }),
    accountRef,
    accountRefAliases: seat.accountRefAliases ?? [],
  };
}

/** Banked resets with their expiry, read from the provider now. Spends nothing. */
export async function providerAccountsResetOptions(
  value: unknown,
): Promise<ProviderAccountsResetOptionsResult> {
  const seat = await resolveSeat(seatParams(value));
  const { observation } = await observeSeat(seat.vars, seat.runner, seat.binding, {
    resetDetails: true,
  });
  if (!observation?.quota) throw new GatewayMethodError(...REFUSALS.unavailable);
  if (canonicalAccountIdentity(seat.runner, observation.identity ?? {}) !== seat.identity)
    throw new GatewayMethodError(...REFUSALS['identity-changed']);
  const { windows, observedAt, resetCredits } = observation.quota;
  const pending = resetJournal().unresolved(seat);
  return {
    windows,
    observedAt,
    ...(resetCredits ? { resetCredits } : {}),
    ...(pending
      ? {
          unresolved: {
            requestId: pending.requestId,
            ...(pending.creditId ? { creditId: pending.creditId } : {}),
          },
        }
      : {}),
  };
}

/** Whether an email-only login could be any of several workspaces, as last sampled. */
function emailIsShared({ runner, emailIdentity }: ResolvedSeat): boolean {
  const workspaces = retainedAccountSnapshots()
    .flatMap(({ runners }) => runners.find((row) => row.runner === runner)?.seats ?? [])
    .filter(
      (row) => canonicalAccountIdentity(runner, { email: row.accountEmail }) === emailIdentity,
    )
    .flatMap((row) => row.accountIdentity ?? [])
    .filter((found) => found !== emailIdentity);
  return new Set(workspaces).size > 1;
}

/** Machine to the seat labels that hold this account, as last sampled. */
function seatsOfAccount(seat: ResolvedSeat): Map<string, string[]> {
  const { runner, identity } = seat;
  const emailIdentity = emailIsShared(seat) ? null : seat.emailIdentity;
  return new Map(
    retainedAccountSnapshots().flatMap(({ machine, runners }) => {
      const labels = (runners.find((row) => row.runner === runner)?.seats ?? []).flatMap((row) =>
        row.seat && (row.accountIdentity === identity || row.accountIdentity === emailIdentity)
          ? [row.seat.profile]
          : [],
      );
      return labels.length ? [[machine, labels] as const] : [];
    }),
  );
}

/** End the account's cooling on this gateway and on every host that keeps its own. */
async function clearCooling(seat: ResolvedSeat, holders: Map<string, string[]>): Promise<void> {
  const { runner, identity, emailIdentity } = seat;
  const identities = [identity, ...(emailIdentity ? [emailIdentity] : [])];
  clearAccountExhaustion({ provider: runner, identities });
  await Promise.all(
    [...holders].map(async ([machine, labels]) => {
      try {
        const vars = await machineVars(machine);
        for (const label of labels)
          await hostRecordAccountSuccess({ vars, label, provider: runner });
      } catch {
        // An unreachable host keeps its own fence until the old reset; its row still shows it.
        console.warn(`[account-resets] ${machine}/${runner} cooling not cleared`);
        holders.delete(machine);
      }
    }),
  );
  dropAccountCooling(
    (machine, row, { label }) =>
      row.runner === runner &&
      holders.has(machine) &&
      (identities.includes(label) || holders.get(machine)!.includes(label)),
  );
}

type Attempt = Omit<ResetAttemptLine, 'event' | 'at'>;
const record = (
  attempt: Attempt,
  line: Partial<ResetAttemptLine> & Pick<ResetAttemptLine, 'event'>,
) => resetJournal().append({ ...attempt, ...line, at: new Date().toISOString() });

async function spend(
  seat: ResolvedSeat,
  attempt: Attempt,
): Promise<ProviderAccountsUseResetResult> {
  const { requestId, creditId } = attempt;
  const retry = resetJournal().find(requestId) !== undefined;
  // On disk first: after a crash the retry must repeat this key.
  record(attempt, { event: retry ? 'retried' : 'requested' });
  const answer = await useSeatReset(seat.vars, seat.runner, seat.binding, {
    expectedIdentity: seat.identity,
    idempotencyKey: requestId,
    ...(creditId ? { creditId } : {}),
  });
  if (answer.status === 'refused') {
    record(attempt, { event: 'refused', reason: answer.reason });
    throw new GatewayMethodError(...REFUSALS[answer.reason]);
  }
  if (answer.status === 'unknown') {
    record(attempt, { event: 'unresolved' });
    throw new GatewayMethodError(
      'RESET_OUTCOME_UNKNOWN',
      'No answer arrived, so the reset may have been applied. Trying again cannot use a second credit.',
    );
  }
  const { outcome, quota } = answer;
  const applied = outcome === 'reset' || outcome === 'alreadyRedeemed';
  const confirmed = applied && quota !== undefined && quotaAvailable(quota.windows);
  const limits = confirmed ? 'confirmed' : applied ? 'unconfirmed' : 'unchanged';
  const holders = seatsOfAccount(seat);
  const machines = [...new Set([seat.vars.machine, ...holders.keys()])];
  // Before the attempt settles, so a failure here is retried under the same key.
  if (confirmed) await clearCooling(seat, holders);
  record(attempt, {
    event: 'settled',
    outcome,
    limits,
    ...(confirmed ? { confirmedAt: quota.observedAt } : {}),
  });
  void resampleProviderAccounts(machines);
  return { requestId, outcome, limits };
}

interface RunningAttempt {
  attempt: Attempt;
  result: Promise<ProviderAccountsUseResetResult>;
}
const running = new Set<RunningAttempt>();

/** Ties another request to an attempt first, so its own retry cannot start a second one. */
function join(attempt: Attempt, joinedId: string, actor: string): void {
  if (!resetJournal().find(joinedId)) record({ ...attempt, actor }, { event: 'joined', joinedId });
}

export async function providerAccountsUseReset(
  value: unknown,
  caller: { principal: Principal; clientKind?: string; clientName?: string },
): Promise<ProviderAccountsUseResetResult> {
  // Agents and automation hold service credentials or use the CLI, which names itself; Command
  // Center does not. A reset is a person's decision.
  if (caller.principal.subject.type !== 'person' || caller.clientKind !== 'ui' || caller.clientName)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Only a signed-in admin can use a reset, from Command Center.',
    );
  const params = useResetParams(value);
  const { creditId, machine, profile, runner } = params;
  const journal = resetJournal();
  const settled = (seat: ResetAccount) => {
    const known = journal.find(params.requestId);
    if (!known) return undefined;
    if (known.creditId !== creditId || !sameAccount(known.account, seat))
      throw invalid('requestId names another attempt');
    return known.result;
  };
  const earlier = settled({ accountRef: params.accountRef, accountRefAliases: [] });
  if (earlier) return earlier;
  const seat = await resolveSeat(params);
  if (seat.identity === seat.emailIdentity && emailIsShared(seat))
    throw new GatewayMethodError(
      'RESET_UNAVAILABLE',
      'This machine does not say which workspace it is signed in to. Update its runner. Nothing was used.',
    );

  // Nothing below awaits before the account is claimed.
  const actor = caller.principal.id;
  const active = [...running].find((entry) => sameAccount(entry.attempt, seat));
  if (active) {
    if (active.attempt.creditId === creditId) {
      join(active.attempt, params.requestId, actor);
      return active.result;
    }
    throw new GatewayMethodError('RESET_IN_PROGRESS', 'Another reset of this account is running.');
  }
  const answered = settled(seat) ?? (creditId ? journal.spent(seat, creditId)?.result : undefined);
  if (answered) return answered;
  const pending = journal.unresolved(seat);
  if (pending && pending.creditId !== creditId)
    throw new GatewayMethodError(
      'RESET_UNRESOLVED',
      'An earlier reset of this account has no known outcome. Retry that one first.',
      { details: { requestId: pending.requestId } },
    );
  const attempt: Attempt = {
    actor,
    requestId: pending?.requestId ?? params.requestId,
    accountRef: seat.accountRef,
    accountRefAliases: seat.accountRefAliases,
    machine,
    runner,
    profile,
    ...(creditId ? { creditId } : {}),
  };
  if (pending) join(attempt, params.requestId, actor);
  const entry = { attempt, result: spend(seat, attempt) };
  running.add(entry);
  try {
    return await entry.result;
  } finally {
    running.delete(entry);
  }
}
