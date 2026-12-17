import { resolve } from 'node:path';

import { Events, Methods } from '@farmslot/protocol';

import { farmslotRoot } from '../fleet/state.js';
import { initNativeWaitingEscalation } from '../native-control/waiting-escalation.js';
import { NativeStallMonitor } from '../observability/native-stalls.js';
import type { PRMonitoringService } from '../pr-monitoring/service.js';
import { PRPushService } from '../pr-push/service.js';
import { prPushSources } from '../pr-push/sources.js';
import { assertPushRegistration, PRPushStore } from '../pr-push/store.js';
import { teamNotificationAudience } from '../pr-rules/notification-audience.js';
import type { PRRuleService } from '../pr-rules/service.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { ownerAdminAuthority } from '../security/authorization.js';
import { isStandaloneAdmin } from '../security/native-standalone.js';
import {
  assertNoClientOwnerFields,
  currentSessionOriginator,
  principalOwnerGeneration,
} from '../security/work-originator.js';

let service: PRPushService | undefined;
let stalls: NativeStallMonitor | undefined;
export async function initPRPush(
  auth: GatewayAuthRuntime,
  monitors: PRMonitoringService,
  rules: PRRuleService,
  poll: boolean,
  publish: (ownerId: string, event: string, payload: unknown) => void,
): Promise<void> {
  service?.stop();
  stalls?.stop();
  const authorized = ownerAdminAuthority(auth);
  const stallMonitor = new NativeStallMonitor(() => service?.wake());
  stalls = stallMonitor;
  service = new PRPushService(
    await PRPushStore.load(resolve(farmslotRoot(), '.pr-push.json')),
    authorized,
    (id) => {
      const principal = auth.resolver.resolvePrincipalId(id, principalOwnerGeneration(id));
      return prPushSources(
        id,
        monitors,
        rules,
        authorized,
        Date.now(),
        principal.ok && isStandaloneAdmin(principal.principal) ? stallMonitor.current() : [],
      );
    },
    undefined,
    (id, value) => publish(id, Events.PR_PUSH_UPDATED, value),
    () => [
      ...monitors.store.snapshot().monitors,
      ...teamNotificationAudience(rules.store.snapshot().teams),
    ],
    async (ownerId, sourceId) => {
      // A stall has no owner record to update; the push store keeps its acknowledgement.
      if (sourceId.startsWith('native-stall:')) return;
      if (sourceId.startsWith('rule:')) {
        await rules.acknowledgeAction(ownerId, sourceId.slice(5));
        return;
      }
      for (const monitor of monitors.store.list(ownerId)) {
        const incident = monitor.incidents.find(
          (incident) => sourceId === `monitor:${monitor.id}:${incident.id}`,
        );
        if (incident) {
          await monitors.acknowledge(monitor.id, ownerId, monitor.revision, incident.id);
          return;
        }
      }
    },
  );
  initNativeWaitingEscalation(poll);
  if (!poll) return;
  service.start();
  stallMonitor.start();
}
export async function prPushMethod(method: string, value: unknown): Promise<unknown> {
  if (!service) throw new Error('PR push delivery is not initialized');
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal')
    throw new Error('An authenticated notification principal is required');
  const id = originator.principalId;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Parameters must be an object');
  const p = value as Record<string, unknown>;
  assertNoClientOwnerFields(p);
  if (method === Methods.PR_PUSH_LIST) return service.list(id);
  if (method === Methods.PR_PUSH_REGISTER) {
    assertPushRegistration(p);
    return { device: await service.register(id, p) };
  }
  if (method === Methods.PR_PUSH_UNREGISTER) {
    if (typeof p.installationId !== 'string') throw new Error('installationId is required');
    await service.unregister(id, p.installationId);
    return { unregistered: true };
  }
  if (method === Methods.PR_PUSH_ACKNOWLEDGE) {
    if (typeof p.sourceId !== 'string') throw new Error('sourceId is required');
    await service.acknowledge(id, p.sourceId);
    return { acknowledged: true };
  }
  throw new Error('Unknown PR push method');
}
