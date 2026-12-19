// ADR-080 Part B test fixture: a real registry and store over a modelled device.
// The device model is the only stand-in: it keeps the state a host tool would
// read (installed app + data, residue, marker), survives "restarts", and
// records every install so a test can prove no borrower ever saw another's data.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import {
  type IsolationCheckResult,
  type RuntimeCapabilityCatalogEntry,
  type RuntimeCapabilityIsolationPolicy,
  type RuntimeCapabilityLeaseAuthority,
  sharedDevicePhysicalId,
  type SlotSharedDevice,
} from '@farmslot/protocol';

import { RuntimeCapabilityRegistry, type RuntimeCapabilityRegistryOptions } from '../registry.js';
import { RuntimeCapabilityStore, type RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { SharedDeviceHostAdapter, SharedDeviceHostContext } from './handoff.js';

export const POLICY: RuntimeCapabilityIsolationPolicy = {
  id: 'wallet',
  requiresDedicated: true,
  outgoing: [
    { step: 'clear-app-data', bundleIds: ['io.test.app'] },
    { step: 'uninstall-app', bundleIds: ['io.test.app'] },
    { step: 'remove-port-mappings' },
  ],
  postconditions: [
    { check: 'apps-absent', bundleIds: ['io.test.app'] },
    { check: 'stores-empty' },
    { check: 'no-lease-port-mappings' },
    { check: 'device-healthy' },
  ],
  incoming: [
    { check: 'trusted-preflight' },
    { check: 'marker-absent' },
    { check: 'marker-written' },
    { check: 'endpoint-bound', expect: 'borrower-metro-port' },
  ],
};

export const DEVICE: SlotSharedDevice = {
  resourceId: 'ios-sim',
  sharedId: 'ios-sim-1',
  deviceClass: 'ios-simulator',
  physicalId: sharedDevicePhysicalId('m', 'ios-simulator', 'SIM-1'),
  identity: { simulator: 'SIM-1' },
  isolation: 'wallet',
};

/** What host tools would observe on the one shared device. */
export class DeviceModel {
  app: { owner: string; data?: string } | undefined;
  residue = false;
  marker: string | undefined;
  mappings = new Set<number>();
  /** Every install, with what the borrower could read at that moment. */
  readonly installs: Array<{ runId: string; sawData?: string; sawResidue: boolean }> = [];
  /** Forced results for a named step or check (`fail`, `inconclusive`). */
  readonly forced = new Map<string, IsolationCheckResult>();
  readonly log: string[] = [];

  install(runId: string): void {
    this.installs.push({ runId, sawData: this.app?.data, sawResidue: this.residue });
    this.app = { owner: runId, data: `${runId}-secrets` };
  }

  get exposures(): string[] {
    return this.installs.flatMap((install) =>
      (install.sawData && !install.sawData.startsWith(install.runId)) || install.sawResidue
        ? [`${install.runId} saw ${install.sawData ?? 'residue'}`]
        : [],
    );
  }

  get empty(): boolean {
    return !this.app && !this.residue && !this.marker && this.mappings.size === 0;
  }

  private result(name: string, pass: boolean): IsolationCheckResult {
    this.log.push(name);
    return this.forced.get(name) ?? (pass ? 'pass' : 'fail');
  }

  adapter(): SharedDeviceHostAdapter {
    return {
      runStep: async (step, context: SharedDeviceHostContext) => {
        if (this.forced.has(step.step)) return this.result(step.step, false);
        if (step.step === 'clear-app-data' && this.app) this.app.data = undefined;
        if (step.step === 'uninstall-app') this.app = undefined;
        if (step.step === 'remove-port-mappings' && context.metroPort) {
          this.mappings.delete(context.metroPort);
        }
        return this.result(step.step, true);
      },
      check: async (check, context) => {
        switch (check.check) {
          case 'apps-absent':
            return this.result(check.check, !this.app);
          case 'stores-empty':
            return this.result(check.check, !this.app?.data && !this.residue);
          case 'no-lease-port-mappings':
            return this.result(check.check, this.mappings.size === 0);
          case 'trusted-preflight':
            return this.result(check.check, !this.app && !this.residue);
          case 'marker-absent':
            return this.result(check.check, !this.marker);
          case 'marker-written':
            this.marker = context.windowId;
            return this.result(check.check, true);
          default:
            return this.result(check.check, true);
        }
      },
      clearMarker: async () => {
        this.marker = undefined;
        return this.result('clear-marker', true);
      },
    };
  }
}

export function sharedEntry(id = 'sim-app'): RuntimeCapabilityCatalogEntry {
  const action = (name: string) => ({ kind: 'slot-action' as const, actionId: `${id}.${name}` });
  return {
    id,
    project: 'pack',
    label: id,
    version: '1',
    dependencies: [],
    sharePolicy: 'exclusive',
    cost: {
      class: 'low',
      resources: [{ id: DEVICE.physicalId, access: 'exclusive', kind: 'device', scope: 'fleet' }],
    },
    actions: { acquire: action('acquire'), health: action('health'), release: action('release') },
    releaseEffects: [],
    provenance: { project: 'pack', providerId: id, version: '1', digest: `digest-${id}` },
    availability: { state: 'available' },
  };
}

/** A store that dies right after its Nth durable write, like a gateway crash. */
export class CrashingStore extends RuntimeCapabilityStore {
  writes = 0;
  constructor(
    file: string,
    private readonly crashAfter = Number.POSITIVE_INFINITY,
  ) {
    super(file);
  }
  override async replace(snapshot: RuntimeCapabilityStoreSnapshot): Promise<void> {
    await super.replace(snapshot);
    if (++this.writes === this.crashAfter) throw new Error('simulated gateway crash');
  }
}

export interface SharedFixture {
  device: DeviceModel;
  storePath: string;
  open(
    store?: RuntimeCapabilityStore,
    extra?: Partial<RuntimeCapabilityRegistryOptions>,
  ): RuntimeCapabilityRegistry;
}

const METRO: Record<string, number> = { 'slot-a': 8081, 'slot-b': 8082, 'slot-c': 8083 };

export async function sharedFixture(t: Pick<TestContext, 'after'>): Promise<SharedFixture> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'shared-device-windows-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storePath = path.join(directory, 'leases.json');
  const device = new DeviceModel();
  let clock = Date.parse('2026-12-19T00:00:00.000Z');
  let nextId = 0;
  const authority = (runId: string): RuntimeCapabilityLeaseAuthority => ({
    kind: 'principal',
    principalId: `principal-${runId}`,
    principalGeneration: 1,
  });
  return {
    device,
    storePath,
    open(store = new RuntimeCapabilityStore(storePath), extra = {}) {
      return new RuntimeCapabilityRegistry({
        store,
        catalogForSlot: async (slotId) => ({
          slotId,
          project: 'pack',
          machine: 'm',
          capabilities: [sharedEntry()],
          sharedDevice: { device: DEVICE, policy: POLICY, metroPort: METRO[slotId] },
        }),
        runAction: async (slotId, action, _parameters, _declared, ownerRunId) => {
          const name = action.kind === 'slot-action' ? action.actionId : action.action;
          device.log.push(`${slotId}:${name}`);
          if (name.endsWith('.release') && device.forced.get('stop') === 'fail') {
            return { ok: false, unavailable: true, detail: 'node unreachable' };
          }
          // Only providers that claim the shared device install on it.
          if (name.endsWith('.acquire') && ownerRunId && !name.startsWith('token.')) {
            device.install(ownerRunId);
            device.mappings.add(METRO[slotId]!);
            if (device.forced.get('boot') === 'fail')
              return { ok: false, detail: 'boot cancelled' };
          }
          return { ok: true };
        },
        sharedDevices: {
          adapter: device.adapter(),
          slotEpochFor: () => 1,
          authorityForRun: authority,
        },
        leaseId: () => `lease-${++nextId}-${Math.random().toString(36).slice(2, 6)}`,
        now: () => new Date((clock += 1000)),
        ...extra,
      });
    },
  };
}

export function acquireShared(
  registry: RuntimeCapabilityRegistry,
  slotId: string,
  runId: string,
  queueOnConflict = false,
) {
  return registry.acquire({
    slotId,
    capabilityId: 'sim-app',
    ownerRunId: runId,
    proofRequirement: { capabilityId: 'sim-app', reason: 'shared proof', mode: 'state' },
    ...(queueOnConflict ? { queueOnConflict } : {}),
  });
}
