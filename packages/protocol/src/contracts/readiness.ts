/**
 * Readiness record: what a harness did to make a checkout ready for a task and
 * whether it succeeded. Farmslot defines the shape; a harness (mm-harness) fills
 * the steps. Lives at `<artifacts dir>/sandbox.json` — the task's `artifacts/`
 * for a skill run, the checkout runtime dir for a farm slot.
 */

export const READINESS_RECORD = 'sandbox.json';

export type ReadinessStepStatus = 'pass' | 'fail' | 'skipped';

export interface ReadinessStep {
  /** Stable step id, e.g. `doctor`, `status`, `launch`, `fixtures`, `verify`. */
  id: string;
  /** The exact command line the harness ran. */
  command: string;
  status: ReadinessStepStatus;
  exitCode: number;
  /** Report the step produced, relative to the record's directory, when it wrote one. */
  reportPath?: string;
  /** One-line reason for a fail or skip. */
  reason?: string;
}

export interface ReadinessRecord {
  schemaVersion: 1;
  harness: {
    name: string;
    version: string;
    /** How the executable was chosen: env override, task-local lock, PATH, … */
    source: string;
    executable: string;
  };
  platform: string;
  mobilePlatform?: 'ios' | 'android';
  steps: ReadinessStep[];
  /** True when every non-skipped step passed. */
  ready: boolean;
  recordedAt: string;
}

// Pack auto-update contracts (gateway idle scheduler, RPC status, and doctor checks).
export type PackAutoUpdateResultKind = 'updated' | 'skipped' | 'failed';
export type PackAutoUpdateVersions = Record<string, string | null>;
export type PackAutoUpdateConfig = {
  enabled: boolean;
  interval_hours: number;
  timeout_minutes: number;
};
export const DEFAULT_PACK_AUTO_UPDATE_CONFIG: PackAutoUpdateConfig = {
  enabled: true,
  interval_hours: 12,
  timeout_minutes: 45,
};
export const PACK_AUTO_UPDATE_STALE_HOURS = 72;

export interface PersistedPackAutoUpdateRecord {
  lastAttemptAt: string | null;
  enabled: boolean;
  lastResult: PackAutoUpdateResultKind | null;
  reason: string | null;
  exitCode: number | null;
  lastCheck: string | null;
  lastUpdate: string | null;
  lastFailure: string | null;
  before?: PackAutoUpdateVersions;
  after?: PackAutoUpdateVersions;
  log: string | null;
}
export interface PackAutoUpdateStatus extends Omit<PersistedPackAutoUpdateRecord, 'lastAttemptAt'> {
  pack: string;
  nextCheck: string | null;
  running: boolean;
}
export type PackAutoUpdateStatusParams = { pack?: string };
export type PackAutoUpdateStatusResult = {
  config: PackAutoUpdateConfig;
  updating: boolean;
  activePack: string | null;
  packs: PackAutoUpdateStatus[];
};
export type PackAutoUpdateUpdatedPayload = {
  updating: boolean;
  activePack: string | null;
  pack: PackAutoUpdateStatus;
};
export type ParsedPackAutoUpdateOutput = Partial<
  Omit<PersistedPackAutoUpdateRecord, 'lastAttemptAt' | 'lastResult' | 'exitCode'>
> & { lastResult?: PackAutoUpdateResultKind; exitCode?: number };
export const EMPTY_PACK_AUTO_UPDATE_RECORD: PersistedPackAutoUpdateRecord = {
  lastAttemptAt: null,
  enabled: true,
  lastResult: null,
  reason: null,
  exitCode: null,
  lastCheck: null,
  lastUpdate: null,
  lastFailure: null,
  log: null,
};

const VALID_RESULTS = new Set(['updated', 'skipped', 'failed']);
const BENIGN_SKIPS = new Set(
  'recent,not due,not-due,off,disabled,run active,run-active,busy,low battery,low-battery,already running,already-running,offline,maintenance'.split(
    ',',
  ),
);
const PARKED_OR_TERM = new Set(
  'human-gating,needs-decision,paused,blocked,done,failed,cancelled'.split(','),
);
const ACTIVE_SLOT = new Set(['releasing', 'preparing', 'dispatching', 'working']);

function parseVersionsMap(v: unknown): PackAutoUpdateVersions | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const entries = Object.entries(v).filter(([, x]) => typeof x === 'string' || x === null);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Parse the single JSON line emitted by a pack's auto_update hook; drop unknown fields. */
export function parsePackAutoUpdateLine(raw: string): ParsedPackAutoUpdateOutput | null {
  for (const line of raw.trim().split(/\r?\n/u).reverse()) {
    if (!line.trim()) continue;
    try {
      const obj: unknown = JSON.parse(line);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const r = obj as Record<string, unknown>;
      const out: ParsedPackAutoUpdateOutput = {};
      if (typeof r.enabled === 'boolean') out.enabled = r.enabled;
      if (typeof r.lastResult === 'string' && VALID_RESULTS.has(r.lastResult))
        out.lastResult = r.lastResult as PackAutoUpdateResultKind;
      if (typeof r.reason === 'string' || r.reason === null) out.reason = r.reason;
      if (typeof r.exitCode === 'number' && Number.isInteger(r.exitCode)) out.exitCode = r.exitCode;
      for (const k of ['lastCheck', 'lastUpdate', 'lastFailure', 'log'] as const)
        if (typeof r[k] === 'string') out[k] = r[k];
      for (const k of ['before', 'after'] as const) {
        const map = parseVersionsMap(r[k]);
        if (map) out[k] = map;
      }
      return out;
    } catch {
      continue;
    }
  }
  return null;
}

/** Evaluate a pack's auto-update status for `farmslot doctor` and `gateway.doctor`. */
export function evaluatePackAutoUpdateDoctorStatus(
  s: PackAutoUpdateStatus,
  nowMs = Date.now(),
): { ok: true; warn?: true; detail: string; hint?: string } {
  const ok = (detail: string) => ({ ok: true as const, detail });
  const warn = (detail: string) => ({
    ok: true as const,
    warn: true as const,
    detail: `${detail}${s.log ? ` (log: ${s.log})` : ''}`,
    ...(s.log ? { hint: `see log: ${s.log}` } : {}),
  });
  if (s.running) return ok('Updating farm');
  if (!s.enabled) return ok(`off${s.reason && s.reason !== 'off' ? ` (${s.reason})` : ''}`);
  if (s.lastResult === 'failed') return warn(`failed: ${s.reason ?? 'update failed'}`);
  if (s.lastResult === 'skipped') {
    const benign = Boolean(s.reason && BENIGN_SKIPS.has(s.reason.trim().toLowerCase()));
    return benign ? ok(`skipped: ${s.reason}`) : warn(`skipped: ${s.reason ?? 'unknown'}`);
  }
  const ms = s.lastUpdate ? Date.parse(s.lastUpdate) : Number.NaN;
  if (Number.isFinite(ms)) {
    const h = Math.floor(Math.max(0, nowMs - ms) / 3_600_000);
    const age = h < 1 ? 'just now' : `${h}h ago`;
    return h <= PACK_AUTO_UPDATE_STALE_HOURS
      ? ok(`updated ${age}`)
      : warn(`stale: last updated ${age} (>${PACK_AUTO_UPDATE_STALE_HOURS}h)`);
  }
  return warn(`never updated${s.reason ? ` (${s.reason})` : ''}`);
}

/** Parse gateway-level auto_update config (`{ auto_update: ... }` or flat fields). */
export function parsePackAutoUpdateConfig(raw: unknown): PackAutoUpdateConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { ...DEFAULT_PACK_AUTO_UPDATE_CONFIG };
  const r = raw as Record<string, unknown>;
  const c =
    r.auto_update && typeof r.auto_update === 'object' && !Array.isArray(r.auto_update)
      ? (r.auto_update as Record<string, unknown>)
      : r;
  const pos = (v: unknown, fb: number) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb;
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : true,
    interval_hours: pos(c.interval_hours, DEFAULT_PACK_AUTO_UPDATE_CONFIG.interval_hours),
    timeout_minutes: pos(c.timeout_minutes, DEFAULT_PACK_AUTO_UPDATE_CONFIG.timeout_minutes),
  };
}

const failReasonFor = (code: number | null, signal: string | null, fb?: string) =>
  signal
    ? `terminated by ${signal}`
    : code === 2
      ? 'usage error (pack/gateway contract mismatch)'
      : code === 1 || code === null
        ? (fb ?? 'update failed')
        : `exit ${code}`;

const outcomeResultFor = (code: number | null, parsed: ParsedPackAutoUpdateOutput | null) =>
  code === 0
    ? ('updated' as const)
    : code === 10
      ? ('skipped' as const)
      : (code === null && parsed?.lastResult) || ('failed' as const);

function mergeOutcomeBase(
  exitCode: number | null,
  parsed: ParsedPackAutoUpdateOutput | null,
  existing: PersistedPackAutoUpdateRecord | undefined,
  nowIso: string,
  timedOut: boolean,
): PersistedPackAutoUpdateRecord {
  const m = { ...EMPTY_PACK_AUTO_UPDATE_RECORD, ...existing };
  const before = parsed?.before ?? existing?.before;
  const after = parsed?.after ?? existing?.after;
  return {
    ...m,
    lastAttemptAt: existing?.lastAttemptAt ?? nowIso,
    enabled: parsed?.enabled ?? m.enabled,
    exitCode: timedOut ? null : (exitCode ?? parsed?.exitCode ?? null),
    lastCheck: timedOut ? nowIso : (parsed?.lastCheck ?? nowIso),
    log: parsed?.log ?? m.log,
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
  };
}

/** Interpret hook exit code, signal, timeout, and allowlisted stdout JSON into a persisted record. */
export function interpretPackAutoUpdateOutcome(
  exitCode: number | null,
  signal: string | null,
  parsed: ParsedPackAutoUpdateOutput | null,
  existing: PersistedPackAutoUpdateRecord | undefined,
  nowIso: string,
  timedOut: boolean,
  missingReason?: string,
): PersistedPackAutoUpdateRecord {
  const base = mergeOutcomeBase(exitCode, parsed, existing, nowIso, timedOut);
  if (timedOut) return { ...base, lastResult: 'failed', reason: 'timeout', lastFailure: nowIso };
  const code = exitCode ?? parsed?.exitCode ?? null;
  const res = outcomeResultFor(code, parsed);
  const def =
    res === 'skipped'
      ? 'skipped'
      : res === 'failed'
        ? failReasonFor(code, signal, missingReason)
        : null;
  return {
    ...base,
    lastResult: res,
    reason: parsed?.reason ?? def,
    lastUpdate:
      res === 'updated' ? (parsed?.lastUpdate ?? nowIso) : (parsed?.lastUpdate ?? base.lastUpdate),
    lastFailure: res === 'failed' ? (parsed?.lastFailure ?? nowIso) : base.lastFailure,
  };
}

/** Merge persisted gateway status with a newer optional sibling status payload. */
export function buildPackAutoUpdateStatus(
  pack: string,
  saved: Partial<PersistedPackAutoUpdateRecord> | undefined,
  sibling: ParsedPackAutoUpdateOutput | null,
  running: boolean,
  configEnabled: boolean,
  intervalHours: number,
  fallbackNextCheck: string | null,
): PackAutoUpdateStatus {
  const useSib = Boolean(
    sibling && (!saved?.lastCheck || (sibling.lastCheck && sibling.lastCheck >= saved.lastCheck)),
  );
  const { lastAttemptAt, ...rest } = {
    ...EMPTY_PACK_AUTO_UPDATE_RECORD,
    ...saved,
    ...(useSib ? sibling : {}),
  };
  const lastMs = lastAttemptAt ? Date.parse(lastAttemptAt) : Number.NaN;
  const nextCheck =
    configEnabled && rest.enabled && !running
      ? Number.isFinite(lastMs)
        ? new Date(lastMs + intervalHours * 3_600_000).toISOString()
        : fallbackNextCheck
      : null;
  return { ...rest, pack, nextCheck, running };
}

/** Pure check: whether a slot holds a live claim/work that blocks idle pack auto-update. */
export function slotBlocksPackAutoUpdate(
  slot: {
    manualReservation?: unknown;
    handoffRunId?: string | null;
    phase?: string | null;
    lifecycle?: string | null;
    currentRunId?: string | null;
  },
  runsById: ReadonlyMap<string, { status: string }>,
): boolean {
  if (slot.manualReservation != null || slot.handoffRunId) return true;
  if (
    (slot.phase && ACTIVE_SLOT.has(slot.phase)) ||
    (slot.lifecycle === 'held' && slot.phase === 'occupied')
  )
    return true;
  if (!slot.currentRunId) return false;
  const owner = runsById.get(slot.currentRunId);
  return owner
    ? !PARKED_OR_TERM.has(owner.status)
    : slot.lifecycle === 'busy' || slot.lifecycle === 'held';
}
