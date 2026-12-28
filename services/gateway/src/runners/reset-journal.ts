/**
 * Every attempt to spend a banked reset, as an append-only file: the audit trail, and what keeps a
 * retry on its first idempotency key across a gateway restart. A line is on disk before the request
 * it describes leaves. Accounts appear only as opaque references.
 */
import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import type { ProviderAccountsUseResetResult } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';

/** A seat's account: its own reference, then those of its less specific identities. */
export interface ResetAccount {
  accountRef: string;
  accountRefAliases: string[];
}

/** Two workspaces of one email share only that alias, and their credits are separate. */
export function sameAccount(a: ResetAccount, b: ResetAccount): boolean {
  return (
    a.accountRef === b.accountRef ||
    a.accountRefAliases.includes(b.accountRef) ||
    b.accountRefAliases.includes(a.accountRef)
  );
}

export interface ResetAttemptLine extends ResetAccount {
  /**
   * `requested` and `retried` precede a send; `refused` sent nothing; `unresolved` got no answer;
   * `settled` carries the provider's; `joined` ties a second request to the attempt it waits for.
   */
  event: 'requested' | 'retried' | 'refused' | 'unresolved' | 'settled' | 'joined';
  at: string;
  /** Principal id of the person who confirmed it. */
  actor: string;
  requestId: string;
  /** The other request of a `joined` line. */
  joinedId?: string;
  machine: string;
  runner: string;
  profile: string;
  creditId?: string;
  reason?: string;
  outcome?: ProviderAccountsUseResetResult['outcome'];
  limits?: ProviderAccountsUseResetResult['limits'];
  /** When the sample that confirmed the new limits was read. */
  confirmedAt?: string;
}

export interface ResetAttempt {
  requestId: string;
  runner: string;
  creditId?: string;
  account: ResetAccount;
  sends: number;
  /** Absent while no answer is known: the credit may be spent. */
  result?: ProviderAccountsUseResetResult;
}

export function resetJournalPath(): string {
  if (isGatewayTestProcess(process.env, process.argv))
    return path.join(isolatedTestPath('farmslot-test-reset-journal'), 'account-resets.ndjson');
  return path.join(currentFarmPaths('gateway').config, 'account-resets.ndjson');
}

export class ResetJournal {
  /** By request id; requests that joined an attempt share its entry. */
  private readonly attempts = new Map<string, ResetAttempt>();
  /** Account reference to the latest sample that confirmed limits after a reset. */
  private readonly confirmed = new Map<string, number>();

  constructor(private readonly file: string) {
    for (const line of this.read()) this.apply(line);
  }

  private read(): ResetAttemptLine[] {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const complete = text.lastIndexOf('\n') + 1;
    // A crash while appending: the request that line precedes was never sent.
    if (complete < text.length)
      truncateSync(this.file, Buffer.byteLength(text.slice(0, complete), 'utf8'));
    // Any other damage throws: without the history, a retry could spend a second credit.
    return text
      .slice(0, complete)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ResetAttemptLine);
  }

  private apply(line: ResetAttemptLine): void {
    const { accountRef, accountRefAliases } = line;
    const attempt = this.attempts.get(line.requestId);
    if (line.event === 'requested' || line.event === 'retried') {
      if (!attempt) {
        this.attempts.set(line.requestId, {
          requestId: line.requestId,
          runner: line.runner,
          ...(line.creditId ? { creditId: line.creditId } : {}),
          account: { accountRef, accountRefAliases },
          sends: 1,
        });
        return;
      }
      attempt.sends += 1;
      // A host that knows the workspace names the account better than an email-only one.
      if (!attempt.account.accountRefAliases.length)
        attempt.account = { accountRef, accountRefAliases };
    } else if (line.event === 'joined') {
      if (attempt && line.joinedId) this.attempts.set(line.joinedId, attempt);
    } else if (line.event === 'refused') {
      // A refused retry says nothing about the send before it.
      if (!attempt) return;
      attempt.sends -= 1;
      if (attempt.sends) return;
      for (const [id, entry] of this.attempts) if (entry === attempt) this.attempts.delete(id);
    } else if (line.event === 'settled' && attempt && line.outcome && line.limits) {
      attempt.result = {
        requestId: line.requestId,
        outcome: line.outcome,
        limits: line.limits,
      };
      if (line.confirmedAt)
        for (const ref of [accountRef, ...accountRefAliases])
          this.confirmed.set(
            ref,
            Math.max(this.confirmed.get(ref) ?? 0, Date.parse(line.confirmedAt)),
          );
    }
  }

  append(line: ResetAttemptLine): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const fd = openSync(this.file, 'a', 0o600);
    try {
      const { size } = fstatSync(fd);
      try {
        // Unlike one write call, this repeats until the whole line is out.
        writeFileSync(fd, `${JSON.stringify(line)}\n`);
        fsyncSync(fd);
      } catch (error) {
        // Part of a line would run into the next one and make the history unreadable.
        ftruncateSync(fd, size);
        throw error;
      }
    } finally {
      closeSync(fd);
    }
    this.apply(line);
  }

  find(requestId: string): ResetAttempt | undefined {
    return this.attempts.get(requestId);
  }

  /** The attempt on this account whose outcome is unknown, if any. */
  unresolved(account: ResetAccount): ResetAttempt | undefined {
    return [...this.attempts.values()].find(
      (attempt) => !attempt.result && sameAccount(attempt.account, account),
    );
  }

  /** The attempt that already spent this very credit. */
  spent(account: ResetAccount, creditId: string): ResetAttempt | undefined {
    return [...this.attempts.values()].find(
      ({ result, creditId: used, account: spender }) =>
        used === creditId &&
        (result?.outcome === 'reset' || result?.outcome === 'alreadyRedeemed') &&
        sameAccount(spender, account),
    );
  }

  /** Whether a sample was read before a reset replaced the limits it shows. */
  supersedes(accountRef: string, observedAt: string): boolean {
    const at = this.confirmed.get(accountRef);
    return at !== undefined && Date.parse(observedAt) < at;
  }
}

let journal: ResetJournal | undefined;
/** Opened on first use; the file stays the only owner of its history. */
export function resetJournal(): ResetJournal {
  return (journal ??= new ResetJournal(resetJournalPath()));
}
