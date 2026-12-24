// The gateway's GitHub identity state for one credential store (ADR-084 slice 2).
import {
  type CredentialStoreRuntime,
  type ExternalIdentityRecord,
  GitHubAppApi,
  GitHubIdentityWriter,
  type GitHubOrganizationBinding,
  type MembershipCheckResult,
  readGitHubAppSecret,
} from '@farmslot/credential-store';

import { GatewayMethodError } from '../core/method-error.js';

import { RepositoryAccess } from './repository-access.js';
import { GitHubSignInAttempts } from './sign-in.js';

/** How recent a confirmation must be for a session refresh to rely on it. */
const REFRESH_CONFIRMATION_MS = 5 * 60_000;
/** A refresh waits this long for GitHub, then goes on: the outage limit bounds what it can give. */
const REFRESH_WAIT_MS = 2_500;
/** Leaves room for one more monitor pass inside the hour the ADR promises. */
const HOURLY_DUE_MS = 55 * 60_000;
const CONCURRENT_CHECKS = 5;

export class GitHubIdentityService {
  readonly writer: GitHubIdentityWriter;
  readonly attempts: GitHubSignInAttempts;
  /** What each member may read, for their board. */
  readonly repositories = new RepositoryAccess(() =>
    this.organization() ? this.api() : undefined,
  );
  private client?: { key: string; api: GitHubAppApi };
  private pass?: Promise<void>;

  constructor(
    private readonly store: CredentialStoreRuntime,
    private readonly now = Date.now,
  ) {
    this.writer = new GitHubIdentityWriter(store, now);
    this.attempts = new GitHubSignInAttempts(this, now);
  }

  organization(): GitHubOrganizationBinding | undefined {
    return this.store.snapshot().organization;
  }

  requireOrganization(): GitHubOrganizationBinding {
    const organization = this.organization();
    if (!organization)
      throw new GatewayMethodError(
        'GITHUB_NOT_CONFIGURED',
        'GitHub sign-in is not set up on this gateway.',
      );
    return organization;
  }

  api(): GitHubAppApi {
    const organization = this.requireOrganization();
    const key = JSON.stringify([organization.id, organization.app]);
    if (this.client?.key !== key)
      this.client = {
        key,
        api: new GitHubAppApi(
          organization,
          (name) => readGitHubAppSecret(organization.app.keySet, name, this.store.env),
          this.store.env,
          this.now,
        ),
      };
    return this.client.api;
  }

  /** Asks GitHub about these people and records only clear answers. */
  async check(identities: readonly ExternalIdentityRecord[]): Promise<void> {
    if (!this.organization() || identities.length === 0) return;
    const api = this.api();
    const queue = [...identities];
    const results: MembershipCheckResult[] = [];
    const worker = async (): Promise<void> => {
      for (let identity = queue.shift(); identity; identity = queue.shift()) {
        const checkedAt = this.now();
        const answer = await api.checkMembership(identity.userId);
        if (answer.state === 'unknown') {
          console.warn(`[github] membership unknown for ${identity.principalId}: ${answer.reason}`);
          continue;
        }
        results.push(
          answer.state === 'member'
            ? {
                identityId: identity.id,
                checkedAt,
                outcome: 'member',
                login: answer.login,
                eligible: answer.eligible,
              }
            : { identityId: identity.id, checkedAt, outcome: 'not-member' },
        );
      }
    };
    await Promise.all(Array.from({ length: CONCURRENT_CHECKS }, worker));
    for (const suspended of this.writer.recordMembershipChecks(results))
      console.log(
        `[github] ${suspended.principalId} left the organization: sessions ended, rules paused`,
      );
  }

  async checkUser(userId: number): Promise<void> {
    return this.check(this.active().filter((identity) => identity.userId === userId));
  }

  /** One pass over everybody whose last confirmation is about an hour old. */
  checkDue(): Promise<void> {
    this.pass ??= this.checkOverdue().finally(() => {
      this.pass = undefined;
    });
    return this.pass;
  }

  /** Async so that an unreadable store rejects like any failed check instead of throwing. */
  private async checkOverdue(): Promise<void> {
    await this.check(
      this.active().filter(
        (identity) => this.now() - Date.parse(identity.lastCheckedAt) >= HOURLY_DUE_MS,
      ),
    );
  }

  /** Runs before a device session is refreshed; a late answer still counts when it arrives. */
  async checkBeforeRefresh(person: {
    principalId: string;
    principalGeneration: number;
  }): Promise<void> {
    const identity = this.active().find(
      (record) =>
        record.principalId === person.principalId &&
        record.principalGeneration === person.principalGeneration,
    );
    if (!identity || this.now() - Date.parse(identity.lastCheckedAt) < REFRESH_CONFIRMATION_MS)
      return;
    const check = this.check([identity]).catch((error: unknown) => reportCheckFailure(error));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      check,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REFRESH_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private active(): ExternalIdentityRecord[] {
    return (this.store.snapshot().externalIdentities ?? []).filter(
      (identity) => identity.status === 'active',
    );
  }
}

/** The outage limit keeps counting while checks fail, so a failed one is reported, not fatal. */
export function reportCheckFailure(error: unknown): void {
  console.error(
    `[github] membership check failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/** A startup pass, then one every five minutes; each person is asked about at most hourly. */
export function startMembershipMonitor(
  service: GitHubIdentityService,
  intervalMs = 5 * 60_000,
): () => void {
  const pass = () => void service.checkDue().catch(reportCheckFailure);
  pass();
  const timer = setInterval(pass, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
