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
import { type GitHubAppSecrets, writeGitHubAppSecrets } from './github-app-secrets.js';
import { issuePersonSession } from './person-sessions.js';
import { prepareSecretWork } from './secret-work.js';

export class GitHubIdentityWriter {
  constructor(
    private readonly runtime: CredentialStoreRuntime,
    private readonly now = Date.now,
  ) {}

  /**
   * Upgrades the store to version 3, so it refuses while any gateway runs on this home. The App's
   * keys are written only once nothing can refuse the binding any more: a refusal changes no file.
   */
  bindOrganizationOffline(
    binding: Omit<GitHubOrganizationBinding, 'boundAt'>,
    secrets: GitHubAppSecrets,
  ): GitHubOrganizationBinding {
    return mutateCredentialStore(this.runtime, true, (store) => {
      const bound = bindGitHubOrganization(store, binding, this.now());
      writeGitHubAppSecrets(binding.app.id, secrets, this.runtime.env);
      return bound;
    });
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
  ): Promise<PersonSessionGrant> {
    const secrets = await prepareSecretWork([], 2);
    return mutateCredentialStore(this.runtime, false, (store) =>
      signInGitHubIdentity(store, member, (current, identity) =>
        issuePersonSession(
          current,
          identity.principalId,
          identity.principalGeneration,
          device,
          this.now(),
          { externalIdentityId: identity.id },
          secrets,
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
