// Locked writes of GitHub identity state (ADR-084). The answers from GitHub arrive as arguments:
// nothing here talks to the network, and no caller waits for GitHub while holding the lock.
import type { PersonDeviceDescription, PersonSessionGrant } from '@farmslot/protocol';

import type { CredentialStoreRuntime } from './credential-store.js';
import { mutateCredentialStore } from './credential-store-writer.js';
import {
  applyMembershipChecks,
  bindGitHubOrganization,
  type ConfirmedGitHubMember,
  type ExternalIdentityRecord,
  type GitHubOrganizationBinding,
  linkGitHubIdentity,
  type MembershipCheckResult,
  signInGitHubIdentity,
} from './external-identities.js';
import {
  type GitHubAppSecrets,
  newGitHubAppKeySet,
  preparedGitHubAppKeySet,
  removeGitHubAppSecrets,
  writeGitHubAppSecrets,
} from './github-app-secrets.js';
import { issuePersonSession, type SessionKeyProof } from './person-sessions.js';
import { prepareSecretWork } from './secret-work.js';

/** What `farmslot org init` learned from GitHub. */
export interface GitHubOrganizationDraft extends Omit<
  GitHubOrganizationBinding,
  'boundAt' | 'app'
> {
  app: Omit<GitHubOrganizationBinding['app'], 'keySet'>;
}

export class GitHubIdentityWriter {
  constructor(
    private readonly runtime: CredentialStoreRuntime,
    private readonly now = Date.now,
  ) {}

  /**
   * Upgrades the store to version 3, so it refuses while any gateway runs on this home. The keys go
   * into new files that only a saved binding names: whatever fails, the ones in use stay as they are.
   */
  bindOrganizationOffline(
    { app, ...binding }: GitHubOrganizationDraft,
    secrets: GitHubAppSecrets,
  ): GitHubOrganizationBinding {
    const { env } = this.runtime;
    const keySet = newGitHubAppKeySet(app.id);
    let replaced: string | undefined;
    const bound = mutateCredentialStore(this.runtime, true, (store) => {
      const change = bindGitHubOrganization(
        store,
        { ...binding, app: { ...app, keySet } },
        this.now(),
      );
      replaced = store.organization?.app.keySet;
      writeGitHubAppSecrets(keySet, secrets, env);
      return change;
    });
    // The lock is free again, but no later binding can have picked one of these names.
    if (replaced) removeGitHubAppSecrets(replaced, env);
    removeGitHubAppSecrets(preparedGitHubAppKeySet(app.id), env);
    return bound;
  }

  link(
    person: { principalId: string; principalGeneration: number },
    member: ConfirmedGitHubMember,
  ): ExternalIdentityRecord {
    return mutateCredentialStore(this.runtime, false, (store) =>
      linkGitHubIdentity(store, person, member, this.now()),
    );
  }

  async signIn(
    member: ConfirmedGitHubMember,
    device: PersonDeviceDescription,
    key?: SessionKeyProof,
  ): Promise<PersonSessionGrant> {
    const secrets = await prepareSecretWork([], 2);
    return mutateCredentialStore(this.runtime, false, (store) =>
      signInGitHubIdentity(store, member, this.now(), (current, identity) =>
        issuePersonSession(
          current,
          identity.principalId,
          identity.principalGeneration,
          device,
          this.now(),
          { externalIdentityId: identity.id },
          secrets,
          key,
        ),
      ),
    );
  }

  /** Returns the identities this call suspended. */
  recordMembershipChecks(checks: readonly MembershipCheckResult[]): ExternalIdentityRecord[] {
    if (checks.length === 0) return [];
    return mutateCredentialStore(this.runtime, false, (store) =>
      applyMembershipChecks(store, checks, this.now()),
    );
  }
}
