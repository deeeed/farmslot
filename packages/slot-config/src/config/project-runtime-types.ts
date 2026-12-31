import { type SlotActionDefinition } from '@farmslot/protocol';

export interface RawSlotActionDefinition extends Omit<SlotActionDefinition, 'timeoutMs'> {
  timeoutMs?: number;
  timeout_ms?: number;
}

export type RawRuntimeCapabilityActionRef =
  | { kind?: 'resource'; resource_id?: string; action?: string }
  | { kind?: 'slot-action'; action_id?: string }
  | { kind?: 'node-tool'; tool?: string; profile?: string; action?: string };

export interface RawProjectPrepareCore {
  label?: string;
  description?: string;
  phases?: string[];
  hooks?: Record<string, string>;
}

export interface RawProjectPrepareProfile extends RawProjectPrepareCore {
  requires?: string[];
  fallback?: string;
  pinned_kind?: string;
}

export interface RawProjectPrepareConfig {
  core?: RawProjectPrepareCore;
  compatibility_profile?: string;
  default?: string;
  profiles?: Record<string, RawProjectPrepareProfile>;
  pinned_profiles?: string[] | Record<string, string[]>;
}

export interface RawRuntimeCapabilityCostResource {
  id?: string;
  access?: string;
  kind?: string;
  scope?: string;
  capacity?: number;
  binding?: string;
}

export interface RawRuntimeCapabilityAffectedResource {
  resource_id?: string;
  ownership?: string;
  release_effect?: string;
}

export interface RawRuntimeCapabilityProvider {
  label?: string;
  description?: string;
  version?: string;
  dependencies?: string[];
  share_policy?: string;
  cost?: {
    class?: string;
    resources?: RawRuntimeCapabilityCostResource[];
  };
  parameters?: Record<string, unknown>;
  actions?: {
    acquire?: RawRuntimeCapabilityActionRef;
    health?: RawRuntimeCapabilityActionRef;
    release?: RawRuntimeCapabilityActionRef;
  };
  affected_resources?: RawRuntimeCapabilityAffectedResource[];
  release_effects?: string[];
  keep_warm_ms?: number;
  retention?: Record<string, string>;
}

export interface RawHostPressureAdmissionConfig {
  mode?: string;
  load1_critical_multiplier?: number;
  cpu_critical_percent?: number;
  memory_critical_percent?: number;
  disk_critical_percent?: number;
}

export interface RawRuntimeCapabilitiesConfig {
  providers?: Record<string, RawRuntimeCapabilityProvider>;
  posture?: {
    defaults?: Record<string, string>;
  };
  host_pressure_admission?: RawHostPressureAdmissionConfig;
}
