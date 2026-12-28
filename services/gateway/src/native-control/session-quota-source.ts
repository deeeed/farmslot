// What quota watches read outside the engine: the chat's host, its owner's setting, its account.
import { hostname } from 'node:os';

import {
  Events,
  isNativeSessionQuotaReading,
  isNativeSessionQuotaState,
  NATIVE_QUOTA_WAKE_JITTER_MS,
  NATIVE_SESSION_QUOTA_READ,
  NATIVE_SESSION_QUOTA_STATES,
  type NativeSessionQuotaState,
  type NativeSessionQuotaStoppedPayload,
} from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { getOperatorPrefs } from '../methods/operator-prefs.js';
import { accountRefOrNull } from '../runners/account-refs.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import { modelQuotaPool } from '../runners/quota-pools.js';
import { getSeatIdentitiesByLabel } from '../runners/seat-identity-cache.js';
import type { GatewayAuthRuntime } from '../security/auth.js';

import type { QuotaWatchPorts } from './session-watch-quota.js';

export type OwnerEventSender = (event: string, payload: unknown, principalId: string) => void;

/** `local` chats run on the gateway's own machine, which samples name by its host name. */
export function quotaSampleCovers(machine: string): (node: string) => boolean {
  const local = isLocal(undefined, machine);
  return (node) => node === machine || (node === 'local' && local);
}

function accountRef(node: string, { runner, profileId }: NativeSessionQuotaState): string {
  const machine = node === 'local' ? hostname().replace(/\.local$/u, '') : node;
  const label = profileId ?? AMBIENT_ACCOUNT_LABEL;
  const identity = getSeatIdentitiesByLabel(machine, runner).get(label)?.[0];
  // A login of unknown account is only itself, as in the subscription view.
  return accountRefOrNull(identity ?? `|${runner}|${machine}|${label}`) ?? 'unknown';
}

export function quotaWatchPorts(
  runtime: GatewayAuthRuntime,
  sendToOwner: OwnerEventSender,
): QuotaWatchPorts {
  return {
    jitterMs: () => Math.floor(Math.random() * NATIVE_QUOTA_WAKE_JITTER_MS),
    states: async (owner, executionNodeId, ids) => {
      const rows = await routeNativeExecution(owner, NATIVE_SESSION_QUOTA_STATES, {
        executionNodeId,
        ids,
      });
      if (!Array.isArray(rows) || !rows.every(isNativeSessionQuotaState))
        throw new Error('Native host returned invalid quota states');
      return rows;
    },
    read: async (owner, executionNodeId, sessionId) => {
      const reading = await routeNativeExecution(owner, NATIVE_SESSION_QUOTA_READ, {
        executionNodeId,
        sessionId,
      });
      if (!isNativeSessionQuotaReading(reading))
        throw new Error('Native host returned an invalid quota reading');
      return reading;
    },
    autoResume: async (owner) => {
      const resolution = runtime.resolver.resolvePrincipalId(owner, 0);
      if (!resolution.ok) return false;
      const { preferences } = await getOperatorPrefs(resolution.principal, undefined);
      return preferences['chat.quota.autoResume'];
    },
    accountRef,
    modelGroup: ({ runner, model }) => modelQuotaPool(runner, model),
    notifyStopped: ({ sessionId, executionNodeId, ownerPrincipalId }) =>
      sendToOwner(
        Events.NATIVE_SESSION_QUOTA_STOPPED,
        {
          sessionId,
          executionNodeId,
          message: 'The usage limit still applied after 3 retries. Auto-resume stopped.',
        } satisfies NativeSessionQuotaStoppedPayload,
        ownerPrincipalId,
      ),
  };
}
