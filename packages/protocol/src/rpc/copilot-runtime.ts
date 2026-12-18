import type { SafetyTier } from '../contracts/agents.js';

import type { NativeSessionInfo, NativeSessionTargetParams } from './native-session.js';
import { Methods } from './registry.js';

export const CopilotRuntimeMethods = {
  status: Methods.COPILOT_STATUS,
  configure: Methods.COPILOT_CONFIGURE,
  start: Methods.COPILOT_START,
  stop: Methods.COPILOT_STOP,
  soulGet: Methods.COPILOT_SOUL_GET,
  soulSet: Methods.COPILOT_SOUL_SET,
  memoryGet: Methods.COPILOT_MEMORY_GET,
  memorySet: Methods.COPILOT_MEMORY_SET,
  memoryAppend: Methods.COPILOT_MEMORY_APPEND,
} as const;

/** Maximum UTF-8 byte length accepted for a custom Co-Pilot SOUL.md file. */
export const MAX_COPILOT_SOUL_BYTES = 16 * 1024;

/** Maximum UTF-8 byte length accepted for opt-in curated Co-Pilot MEMORY.md. */
export const MAX_COPILOT_MEMORY_BYTES = 16 * 1024;

/** Maximum UTF-8 byte length for the ephemeral Co-Pilot HANDOVER.md file. */
export const MAX_COPILOT_HANDOVER_BYTES = 4096;

/** Default Co-Pilot session hygiene and automatic rollover thresholds. */
export const DEFAULT_COPILOT_HYGIENE_POLICY = {
  autoRollover: true,
  rolloverContextPercent: 65,
  hardContextPercent: 80,
  maxSessionAgeHours: 24,
  idleMinutesBeforeRollover: 15,
} as const;

export interface CopilotSessionHygienePolicy {
  /** Automatically roll over long/full idle sessions while preserving ephemeral handover context. */
  autoRollover: boolean;
  /** Soft context-window fill percentage (10..95) that triggers rollover once idle. */
  rolloverContextPercent: number;
  /** Hard context-window fill percentage (15..99) that triggers compaction or post-turn rollover. */
  hardContextPercent: number;
  /** Maximum session age in hours before idle rollover. */
  maxSessionAgeHours: number;
  /** Minimum idle minutes before soft-threshold or age-based rollover. */
  idleMinutesBeforeRollover: number;
}

export const COPILOT_TMUX_SESSION = 'farmslot-copilot';
export const COPILOT_TMUX_WINDOW_NAME = 'agent';
export const COPILOT_TMUX_WINDOW_INDEX = '0';
export const COPILOT_TMUX_TARGET = `${COPILOT_TMUX_SESSION}:${COPILOT_TMUX_WINDOW_NAME}.0` as const;

export type CopilotRuntimeStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'reconnecting'
  | 'stopping'
  | 'failed'
  | 'ambiguous';

export type CopilotDeliveryState = 'idle' | 'accepted' | 'deferred' | 'failed';

export interface CopilotDelivery {
  id: string;
  state: CopilotDeliveryState;
  messageId?: string;
  requestedAt: string;
  settledAt?: string;
  reason?: string;
}

export interface CopilotCheckoutIdentity {
  path: string;
  branch: string;
  head: string;
  dirtyFileCount: number;
  dirtyPaths: string[];
}

export interface CopilotWorkloadTotals {
  implementation: number;
  review: number;
  reviewRework: number;
  ciFix: number;
  fullQa: number;
  recipe: number;
  prepare: number;
  devServer: number;
  copilot: number;
  total: number;
}

export interface CopilotHostWorkload extends CopilotWorkloadTotals {
  host: string;
}

export interface CopilotWorkloadSnapshot {
  severity: 'normal' | 'high';
  warning?: string;
  totals: CopilotWorkloadTotals;
  hosts: CopilotHostWorkload[];
  policy: {
    singleton: true;
    automaticCancellation: false;
    automaticDispatch: false;
    automaticFanOut: false;
  };
}

export interface CopilotDangerousLaunchBinding {
  fingerprint: string;
  typedPhrase: string;
  warning: string;
  checkout: string;
  branch: string;
  head: string;
  dirtyFileCount: number;
  runner: string;
  model: string;
  effort?: string;
  safetyTier: 'dangerous';
}

export interface CopilotDangerousConfirmation {
  fingerprint: string;
  typedPhrase: string;
  warningAcknowledged: true;
}

export type CopilotUnavailablePolicy = 'skip' | 'fallback';

export type CopilotPresetId = 'local-sparks-deepseek';

export interface CopilotFallbackTarget {
  runner: string;
  model: string;
  effort?: string;
}

export interface CopilotProviderStatus {
  reachable: boolean;
  reason?: string;
  checkedAt: string;
}

export interface CopilotRuntimeSession {
  runtimeId: string;
  status: CopilotRuntimeStatus;
  /** Configured singleton target; absent until an explicit start. */
  nativeSession?: NativeSessionTargetParams;
  runner: string;
  model: string;
  effort?: string;
  autostart: boolean;
  safetyTier: SafetyTier;
  /** Persisted safety tier used for unattended gateway autostart, isolated from manual one-off starts. */
  autostartSafetyTier?: SafetyTier;
  /** Behavior when the configured provider/model is unreachable on startup (e.g. Sparks switched to Studio). */
  unavailablePolicy?: CopilotUnavailablePolicy;
  /** Ordered fallback targets tried when `unavailablePolicy === 'fallback'`. */
  fallbacks?: CopilotFallbackTarget[];
  /** Active fallback target when running in fallback mode; absent when primary target is running. */
  activeFallback?: CopilotFallbackTarget;
  /** Latest provider reachability check result. */
  providerStatus?: CopilotProviderStatus;
  /** Whether automatic idle/context session rollover is enabled (defaults to true when omitted). */
  autoRollover?: boolean;
  /** Soft context-window fill percentage for idle rollover (default 65). */
  rolloverContextPercent?: number;
  /** Hard context-window fill percentage for compaction or post-turn rollover (default 80). */
  hardContextPercent?: number;
  /** Maximum session age in hours before idle rollover (default 24). */
  maxSessionAgeHours?: number;
  /** Minimum idle minutes required before soft/age rollover (default 15). */
  idleMinutesBeforeRollover?: number;
  /** Native session ID superseded by the most recent rollover (kept readable in archive). */
  previousSessionId?: string;
  /** ISO timestamp of the most recent session rollover. */
  lastRolledOverAt?: string;
  /** Reason recorded for the most recent session rollover. */
  rolloverReason?: string;
  /** Operator-facing persona label; routing stays on the stable `copilot` alias. */
  displayName?: string;
  /** Installed skills the bootstrap brief tells Co-Pilot to load at session start. */
  pinnedSkills?: string[];
  checkout: CopilotCheckoutIdentity;
  workload: CopilotWorkloadSnapshot;
  lastDelivery: CopilotDelivery;
  createdAt?: string;
  startedAt?: string;
  reconnectedAt?: string;
  updatedAt: string;
  stoppedAt?: string;
  terminalReason?: string;
  dangerousLaunch: CopilotDangerousLaunchBinding;
}

export interface CopilotStatusParams {}

export interface CopilotStatusResult {
  session: CopilotRuntimeSession;
}

export interface CopilotConfigureParams {
  preset?: CopilotPresetId;
  runner?: string;
  model?: string;
  effort?: string;
  autostart?: boolean;
  safetyTier?: SafetyTier;
  unavailablePolicy?: CopilotUnavailablePolicy;
  fallbacks?: CopilotFallbackTarget[];
  autoRollover?: boolean;
  rolloverContextPercent?: number;
  hardContextPercent?: number;
  maxSessionAgeHours?: number;
  idleMinutesBeforeRollover?: number;
  /** `null` restores the default `Co-Pilot` label. */
  displayName?: string | null;
  /** `null` clears pinned startup skills. */
  pinnedSkills?: string[] | null;
}

export interface CopilotConfigureResult {
  session: CopilotRuntimeSession;
}

export interface CopilotStartParams {
  mode?: 'start' | 'reconnect' | 'rotate' | 'resume';
  /** Optional reason recorded when rotating (`mode: 'rotate'`). */
  reason?: string;
  runner?: string;
  model?: string;
  effort?: string;
  safetyTier?: SafetyTier;
  confirmation?: CopilotDangerousConfirmation;
}

export interface CopilotStartResult {
  nativeSession?: NativeSessionInfo;
  session: CopilotRuntimeSession;
  reused: boolean;
  reconnected: boolean;
  rotated?: boolean;
}

export interface CopilotStopParams {
  reason?: string;
}

export interface CopilotStopResult {
  ok: true;
  session: CopilotRuntimeSession;
}

export interface CopilotRuntimeUpdatedPayload {
  session: CopilotRuntimeSession;
}

export interface CopilotSoulGetParams {}

export interface CopilotSoulGetResult {
  path: string;
  /** Operator custom layer (SOUL.md); empty when no custom layer is set. */
  content: string;
  /** Bundled Co-Pilot playbook, always applied before the custom layer. */
  defaultContent: string;
  isCustom: boolean;
  updatedAt?: string;
}

export interface CopilotSoulSetParams {
  content?: string;
  reset?: boolean;
}

export interface CopilotSoulSetResult {
  path: string;
  content: string;
  defaultContent: string;
  isCustom: boolean;
  updatedAt?: string;
  bootstrapRefreshed: boolean;
  restartRecommended: boolean;
}

export interface CopilotMemoryGetParams {}

export interface CopilotMemoryGetResult {
  path: string;
  enabled: boolean;
  content: string;
  byteLength: number;
  maxBytes: number;
  updatedAt?: string;
}

export interface CopilotMemorySetParams {
  enabled?: boolean;
  content?: string;
}

export interface CopilotMemorySetResult extends CopilotMemoryGetResult {
  bootstrapRefreshed: boolean;
  restartRecommended: boolean;
}

export interface CopilotMemoryAppendParams {
  entry: string;
  section?: string;
}

export interface CopilotMemoryAppendResult extends CopilotMemoryGetResult {
  appended: boolean;
  duplicate: boolean;
  bootstrapRefreshed: boolean;
  restartRecommended: boolean;
}

export const DEFAULT_COPILOT_DISPLAY_NAME = 'Co-Pilot';
export const COPILOT_DISPLAY_NAME_MAX = 32;
export const COPILOT_PINNED_SKILLS_MAX = 12;
const COPILOT_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;

/** Label shown in sidebars, headers, switchers and badges. Never used for routing. */
export function copilotDisplayName(
  session: Pick<CopilotRuntimeSession, 'displayName'> | null | undefined,
): string {
  return session?.displayName?.trim() || DEFAULT_COPILOT_DISPLAY_NAME;
}

export function isCopilotSkillName(value: unknown): value is string {
  return typeof value === 'string' && COPILOT_SKILL_NAME_RE.test(value);
}

/** Validates persona fields from `copilot.configure`; `undefined` keeps the current value. */
export function parseCopilotPersonaUpdate(
  params: Pick<CopilotConfigureParams, 'displayName' | 'pinnedSkills'>,
): { displayName?: string | null; pinnedSkills?: string[] | null } {
  const update: { displayName?: string | null; pinnedSkills?: string[] | null } = {};
  if (params.displayName !== undefined) {
    if (params.displayName === null) update.displayName = null;
    else {
      const name = typeof params.displayName === 'string' ? params.displayName.trim() : '';
      if (!name || name.length > COPILOT_DISPLAY_NAME_MAX || /[\r\n\t]/.test(name))
        throw new Error(`displayName must be 1-${COPILOT_DISPLAY_NAME_MAX} characters on one line`);
      update.displayName = name === DEFAULT_COPILOT_DISPLAY_NAME ? null : name;
    }
  }
  if (params.pinnedSkills !== undefined) {
    if (params.pinnedSkills === null) update.pinnedSkills = null;
    else {
      if (
        !Array.isArray(params.pinnedSkills) ||
        params.pinnedSkills.length > COPILOT_PINNED_SKILLS_MAX
      )
        throw new Error(
          `pinnedSkills must be a list of at most ${COPILOT_PINNED_SKILLS_MAX} skills`,
        );
      const skills = [...new Set(params.pinnedSkills)];
      const invalid = skills.find((skill) => !isCopilotSkillName(skill));
      if (invalid !== undefined) throw new Error(`Invalid skill name: ${String(invalid)}`);
      update.pinnedSkills = skills.length ? skills : null;
    }
  }
  return update;
}
