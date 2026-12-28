import assert from 'node:assert/strict';
import test from 'node:test';

import type { Principal } from '@farmslot/protocol';

import { providerAccountsUseReset } from './provider-account-resets.js';

const principal = (type: 'person' | 'service'): Principal => ({
  id: 'caller',
  subject: { type, displayName: 'caller' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
});

test('a reset needs a person in Command Center, whatever role the caller holds', async () => {
  const forbidden = { code: 'AUTH_FORBIDDEN' };
  await assert.rejects(
    providerAccountsUseReset({}, { principal: principal('service'), clientKind: 'ui' }),
    forbidden,
  );
  await assert.rejects(
    providerAccountsUseReset(
      {},
      { principal: principal('person'), clientKind: 'ui', clientName: 'farmslot-cli' },
    ),
    forbidden,
  );
  await assert.rejects(
    providerAccountsUseReset({}, { principal: principal('person'), clientKind: 'companion' }),
    forbidden,
  );
  // The one allowed caller gets as far as its parameters.
  await assert.rejects(
    providerAccountsUseReset({}, { principal: principal('person'), clientKind: 'ui' }),
    { code: 'INVALID_PARAMS' },
  );
});
