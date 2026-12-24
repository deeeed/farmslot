// Locked writes for members' own machines (ADR-084 slice 4).
import type { Principal } from '@farmslot/protocol';

import { buildCredential, uniquePrincipalId, validateNativeOwner } from './credential-records.js';
import { generateCredentialSecret } from './credential-secret.js';
import type { CredentialStore, CredentialStoreRuntime } from './credential-store.js';
import { CredentialStoreRefusalError } from './credential-store-lock.js';
import { mutateCredentialStore } from './credential-store-writer.js';
import { authorityBlock, authorityBlockError, externalIdentityOf } from './external-identities.js';

export interface EnrolledNode {
  principalId: string;
  credentialId: string;
}

export class NodeEnrollmentWriter {
  constructor(
    private readonly runtime: CredentialStoreRuntime,
    private readonly now = Date.now,
  ) {}

  /**
   * Creates a machine's principal and its only credential in one write. `reserve` runs first and
   * under the same lock: it checks the name and saves the ids, so that a gateway killed at any
   * later point still knows which credential to revoke.
   */
  enroll(
    machine: string,
    owner: { principalId: string; generation: number },
    reserve: (planned: EnrolledNode, store: CredentialStore) => void,
  ): EnrolledNode & { secret: string } {
    const rawSecret = generateCredentialSecret();
    return mutateCredentialStore(this.runtime, false, (store) => {
      const person = store.principals.find((entry) => entry.id === owner.principalId);
      // ADR-051: native ownership is by id alone, so a replacement at a reused id owns no node.
      if (
        person?.subject.type !== 'person' ||
        (person.generation ?? 0) !== owner.generation ||
        owner.generation !== 0 ||
        !externalIdentityOf(store, person)
      )
        throw new CredentialStoreRefusalError(
          'Only an original account with a linked GitHub login can own a machine.',
          'AUTH_PERSON_REQUIRED',
        );
      const block = authorityBlock(store, person, this.now());
      if (block) throw authorityBlockError(block);
      const displayName = `node-${machine}`;
      const principal: Principal = {
        id: uniquePrincipalId(store, displayName),
        subject: {
          type: 'node',
          displayName,
          machine,
          nativeOwnerPrincipalId: person.id,
          registered: true,
        },
        roles: [],
      };
      validateNativeOwner(store, principal);
      const { record, secret } = buildCredential(
        store,
        principal.id,
        machine,
        'paired',
        rawSecret,
        new Date(this.now()).toISOString(),
      );
      const planned = { principalId: principal.id, credentialId: record.id };
      reserve(planned, store);
      return {
        next: {
          ...store,
          principals: [...store.principals, principal],
          credentials: [...store.credentials, record],
        },
        result: { ...planned, secret },
      };
    });
  }

  /**
   * Ends a member machine's identity: its credentials stop working and neither their ids nor the
   * principal id can be issued again. A second call changes nothing.
   */
  remove(principalId: string): boolean {
    return mutateCredentialStore(this.runtime, false, (store) => {
      const principal = store.principals.find((entry) => entry.id === principalId);
      if (!principal) return { next: store, result: false };
      if (principal.subject.type !== 'node' || !principal.subject.registered)
        throw new CredentialStoreRefusalError(`Principal '${principalId}' is not a member machine`);
      const ended = store.credentials.filter((record) => record.principalId === principalId);
      return {
        next: {
          ...store,
          principals: store.principals.filter((entry) => entry !== principal),
          credentials: store.credentials.filter((record) => !ended.includes(record)),
          retiredPrincipalIds: [...(store.retiredPrincipalIds ?? []), principalId],
          retiredCredentialIds: [
            ...(store.retiredCredentialIds ?? []),
            ...ended.map(({ id }) => id),
          ],
        },
        result: true,
      };
    });
  }
}
