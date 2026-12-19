// ADR-080 Part A: RPC contracts and query validation for `workbench.list`, `workbench.get`,
// and `runtime.capability.claims`.
import {
  isWorkbenchRowKey,
  parseWorkbenchRowKey,
  RUNTIME_CAPABILITY_CLAIM_WAITERS_DEFAULT,
  RUNTIME_CAPABILITY_CLAIM_WAITERS_MAX,
  RUNTIME_CAPABILITY_CLAIMS_LIMIT_DEFAULT,
  RUNTIME_CAPABILITY_CLAIMS_LIMIT_MAX,
  type RuntimeCapabilityClaimEntry,
  WORKBENCH_FACETS,
  WORKBENCH_LIST_LIMIT_DEFAULT,
  WORKBENCH_LIST_LIMIT_MAX,
  type WorkbenchAttentionAction,
  type WorkbenchEntityDetail,
  type WorkbenchEntityKind,
  type WorkbenchEntityRef,
  type WorkbenchFacet,
  type WorkbenchRecord,
  type WorkbenchRowArchetype,
  type WorkbenchRowKey,
} from '../contracts/workbench.js';

import {
  type NativeSessionSearchQuery,
  parseNativeSessionSearchQuery,
} from './native-session-search.js';

export interface WorkbenchListParams {
  facets?: WorkbenchFacet[];
  facet?: WorkbenchFacet;
  kind?: WorkbenchEntityKind;
  query?: string;
  cursor?: string;
  /** 1..100, default 50. */
  limit?: number;
}

export type WorkbenchFacetCounts = Record<WorkbenchFacet, number>;

export type WorkbenchListResult =
  | {
      stale: true;
      revision: string;
    }
  | {
      stale: false;
      revision: string;
      rows: WorkbenchRecord[];
      nextCursor?: string;
      total: number;
      counts: WorkbenchFacetCounts;
      generatedAt: string;
    };

export interface WorkbenchGetParams {
  key: WorkbenchRowKey;
}

export interface WorkbenchGetResult {
  record: WorkbenchRecord;
  detail: WorkbenchEntityDetail;
}

/** Exactly one answer, of the kind the action takes. A quarantine action takes none. */
export interface WorkbenchAttentionResolveParams {
  key: WorkbenchRowKey;
  /** The action as the client read it; refused when the target no longer offers the same one. */
  action: WorkbenchAttentionAction;
  decision?: 'approve' | 'deny';
  answers?: Record<string, string[]>;
  actionId?: string;
}

export interface WorkbenchAttentionResolveResult {
  /** False when the target was reached and stays blocked, with the `reason`. */
  resolved: boolean;
  reason?: string;
}

export interface RuntimeCapabilityClaimsParams {
  machine?: string;
  cursor?: string;
  /** 1..50, default 25. */
  limit?: number;
  /** 0..10, default 10. */
  waitersPerClaim?: number;
}

export interface RuntimeCapabilityClaimsResult {
  claims: RuntimeCapabilityClaimEntry[];
  nextCursor?: string;
  total: number;
  generatedAt: string;
}

export type WorkbenchQueryKindFilter = WorkbenchEntityKind | WorkbenchRowArchetype | 'chat';

export interface WorkbenchSearchQuery extends NativeSessionSearchQuery {
  kind?: WorkbenchQueryKindFilter;
  lease?: string;
}

export interface NormalizedWorkbenchListParams {
  facets: WorkbenchFacet[];
  kind?: WorkbenchEntityKind;
  query?: WorkbenchSearchQuery;
  rawQuery: string;
  cursor?: string;
  limit: number;
}

export interface NormalizedRuntimeCapabilityClaimsParams {
  machine?: string;
  cursor?: string;
  limit: number;
  waitersPerClaim: number;
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const FACET_SET: ReadonlySet<string> = new Set(WORKBENCH_FACETS);
const KIND_SET: ReadonlySet<string> = new Set(['run', 'native', 'terminal']);
const QUERY_KIND_SET: ReadonlySet<string> = new Set([
  'run',
  'native',
  'terminal',
  'native-chat',
  'chat',
  'lead',
  'copilot',
]);
const WORKBENCH_EXTRA_QUALIFIER_RE = /\b(kind|lease):("[^"]*"|\S*)/gi;
const QUERY_MAX = 500;
const CURSOR_MAX = 256;
const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function unquote(value: string): string {
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * Parses ADR-079 qualifiers (`repo:` `pr:` `ticket:` `branch:` `run:` `artifact:` `parent:`
 * `state:`) plus workbench qualifiers (`kind:` and `lease:`) and free text.
 */
export function parseWorkbenchSearchQuery(raw: string): Result<WorkbenchSearchQuery> {
  if (raw.length > QUERY_MAX) {
    return { ok: false, error: `query is longer than ${QUERY_MAX} characters` };
  }
  let kind: WorkbenchQueryKindFilter | undefined;
  let lease: string | undefined;
  let error: string | undefined;
  const remainder = raw.replace(
    WORKBENCH_EXTRA_QUALIFIER_RE,
    (_match, rawKey: string, rawVal: string) => {
      if (error) return '';
      const key = rawKey.toLowerCase();
      const val = unquote(rawVal).trim().toLowerCase();
      if (!val) {
        error = `${key}: needs a value`;
        return '';
      }
      if (key === 'kind') {
        if (kind !== undefined) {
          error = 'kind: may appear only once';
          return '';
        }
        if (!QUERY_KIND_SET.has(val)) {
          error = 'kind: must be run, native, chat, native-chat, terminal, lead, or copilot';
          return '';
        }
        kind = val as WorkbenchQueryKindFilter;
        return '';
      }
      if (lease !== undefined) {
        error = 'lease: may appear only once';
        return '';
      }
      if (val.length > 160) {
        error = 'lease: is longer than 160 characters';
        return '';
      }
      lease = val;
      return '';
    },
  );
  if (error) return { ok: false, error };
  const base = parseNativeSessionSearchQuery(remainder.trim());
  if (!base.ok) return base;
  return {
    ok: true,
    value: {
      ...base.value,
      ...(kind ? { kind } : {}),
      ...(lease ? { lease } : {}),
    },
  };
}

function parseLimit(raw: unknown, fallback: number, max: number, name: string): Result<number> {
  if (raw === undefined) return { ok: true, value: fallback };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    return { ok: false, error: `${name} must be an integer from 1 to ${max}` };
  }
  return { ok: true, value: raw };
}

function parseCursor(raw: unknown): Result<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > CURSOR_MAX) {
    return { ok: false, error: `cursor must be a non-empty string up to ${CURSOR_MAX} chars` };
  }
  return { ok: true, value: raw };
}

function parseFacets(params: Record<string, unknown>): Result<WorkbenchFacet[]> {
  const facets: WorkbenchFacet[] = [];
  if (params.facet !== undefined) {
    if (typeof params.facet !== 'string' || !FACET_SET.has(params.facet)) {
      return { ok: false, error: `facet must be one of: ${WORKBENCH_FACETS.join(', ')}` };
    }
    facets.push(params.facet as WorkbenchFacet);
  }
  if (params.facets !== undefined) {
    if (!Array.isArray(params.facets) || params.facets.length > WORKBENCH_FACETS.length) {
      return { ok: false, error: 'facets must be an array of valid facet names' };
    }
    for (const item of params.facets) {
      if (typeof item !== 'string' || !FACET_SET.has(item)) {
        return { ok: false, error: `Invalid facet: ${String(item)}` };
      }
      if (!facets.includes(item as WorkbenchFacet)) facets.push(item as WorkbenchFacet);
    }
  }
  return { ok: true, value: facets };
}

export function normalizeWorkbenchListParams(
  value: unknown,
): Result<NormalizedWorkbenchListParams> {
  if (value === undefined || value === null) {
    return { ok: true, value: { facets: [], rawQuery: '', limit: WORKBENCH_LIST_LIMIT_DEFAULT } };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Expected workbench.list parameters object' };
  }
  const params = value as Record<string, unknown>;
  const unknown = Object.keys(params).find(
    (key) => !['facets', 'facet', 'kind', 'query', 'cursor', 'limit'].includes(key),
  );
  if (unknown) return { ok: false, error: `Unknown parameter ${unknown}` };

  const facets = parseFacets(params);
  if (!facets.ok) return facets;

  let kind: WorkbenchEntityKind | undefined;
  if (params.kind !== undefined) {
    if (typeof params.kind !== 'string' || !KIND_SET.has(params.kind)) {
      return { ok: false, error: 'kind must be run, native, or terminal' };
    }
    kind = params.kind as WorkbenchEntityKind;
  }

  let query: WorkbenchSearchQuery | undefined;
  let rawQuery = '';
  if (params.query !== undefined) {
    if (typeof params.query !== 'string') return { ok: false, error: 'query must be a string' };
    rawQuery = params.query.trim();
    if (rawQuery) {
      const parsed = parseWorkbenchSearchQuery(rawQuery);
      if (!parsed.ok) return parsed;
      query = parsed.value;
    }
  }

  const cursor = parseCursor(params.cursor);
  if (!cursor.ok) return cursor;

  const limit = parseLimit(
    params.limit,
    WORKBENCH_LIST_LIMIT_DEFAULT,
    WORKBENCH_LIST_LIMIT_MAX,
    'limit',
  );
  if (!limit.ok) return limit;

  return {
    ok: true,
    value: {
      facets: facets.value,
      ...(kind ? { kind } : {}),
      ...(query ? { query } : {}),
      rawQuery,
      ...(cursor.value ? { cursor: cursor.value } : {}),
      limit: limit.value,
    },
  };
}

export function normalizeWorkbenchGetParams(
  value: unknown,
): Result<{ key: WorkbenchRowKey; ref: WorkbenchEntityRef }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Expected workbench.get parameters object' };
  }
  const params = value as Record<string, unknown>;
  const unknown = Object.keys(params).find((key) => key !== 'key');
  if (unknown) return { ok: false, error: `Unknown parameter ${unknown}` };
  const ref = parseWorkbenchRowKey(params.key);
  if (!ref) return { ok: false, error: 'key must be a valid workbench row key' };
  return { ok: true, value: { key: params.key as WorkbenchRowKey, ref } };
}

export function normalizeRuntimeCapabilityClaimsParams(
  value: unknown,
): Result<NormalizedRuntimeCapabilityClaimsParams> {
  if (value === undefined || value === null) {
    return {
      ok: true,
      value: {
        limit: RUNTIME_CAPABILITY_CLAIMS_LIMIT_DEFAULT,
        waitersPerClaim: RUNTIME_CAPABILITY_CLAIM_WAITERS_DEFAULT,
      },
    };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Expected runtime.capability.claims parameters object' };
  }
  const params = value as Record<string, unknown>;
  const unknown = Object.keys(params).find(
    (key) => !['machine', 'cursor', 'limit', 'waitersPerClaim'].includes(key),
  );
  if (unknown) return { ok: false, error: `Unknown parameter ${unknown}` };

  let machine: string | undefined;
  if (params.machine !== undefined) {
    if (typeof params.machine !== 'string' || !MACHINE_RE.test(params.machine)) {
      return { ok: false, error: 'machine must be a valid machine identifier' };
    }
    machine = params.machine;
  }

  const cursor = parseCursor(params.cursor);
  if (!cursor.ok) return cursor;

  const limit = parseLimit(
    params.limit,
    RUNTIME_CAPABILITY_CLAIMS_LIMIT_DEFAULT,
    RUNTIME_CAPABILITY_CLAIMS_LIMIT_MAX,
    'limit',
  );
  if (!limit.ok) return limit;

  let waitersPerClaim = RUNTIME_CAPABILITY_CLAIM_WAITERS_DEFAULT;
  if (params.waitersPerClaim !== undefined) {
    if (
      typeof params.waitersPerClaim !== 'number' ||
      !Number.isInteger(params.waitersPerClaim) ||
      params.waitersPerClaim < 0 ||
      params.waitersPerClaim > RUNTIME_CAPABILITY_CLAIM_WAITERS_MAX
    ) {
      return {
        ok: false,
        error: `waitersPerClaim must be an integer from 0 to ${RUNTIME_CAPABILITY_CLAIM_WAITERS_MAX}`,
      };
    }
    waitersPerClaim = params.waitersPerClaim;
  }

  return {
    ok: true,
    value: {
      ...(machine ? { machine } : {}),
      ...(cursor.value ? { cursor: cursor.value } : {}),
      limit: limit.value,
      waitersPerClaim,
    },
  };
}

const ACTION_FIELDS: Record<
  WorkbenchAttentionAction['kind'],
  Record<string, 'string' | 'number'>
> = {
  'native-request': {
    executionNodeId: 'string',
    sessionId: 'string',
    generation: 'string',
    requestId: 'string',
  },
  'run-gate': { runId: 'string', gateId: 'string' },
  decision: { decisionId: 'string' },
  quarantine: { claimId: 'string', handoffId: 'string', epoch: 'number' },
};

function isAttentionAction(value: unknown): value is WorkbenchAttentionAction {
  if (!value || typeof value !== 'object') return false;
  const action: Record<string, unknown> = { ...value };
  if (typeof action.kind !== 'string' || !Object.hasOwn(ACTION_FIELDS, action.kind)) return false;
  const fields = ACTION_FIELDS[action.kind as WorkbenchAttentionAction['kind']];
  return (
    Object.keys(action).length === Object.keys(fields).length + 1 &&
    Object.entries(fields).every(
      ([name, type]) => typeof action[name] === type && action[name] !== '',
    )
  );
}

/** True when both name the same target at the same generation, request, gate or epoch. */
export function sameWorkbenchAttentionAction(
  a: WorkbenchAttentionAction | undefined,
  b: WorkbenchAttentionAction | undefined,
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  const left: Record<string, unknown> = { ...a };
  const right: Record<string, unknown> = { ...b };
  return Object.keys(ACTION_FIELDS[a.kind]).every((name) => left[name] === right[name]);
}

export function normalizeWorkbenchAttentionResolve(
  value: unknown,
): Result<WorkbenchAttentionResolveParams> {
  const input: Record<string, unknown> = value && typeof value === 'object' ? { ...value } : {};
  const { key, action, decision, answers, actionId } = input;
  const known = ['key', 'action', 'decision', 'answers', 'actionId'];
  const unknown = Object.keys(input).find((name) => !known.includes(name));
  if (unknown) return { ok: false, error: `Unknown parameter ${unknown}` };
  if (!isWorkbenchRowKey(key)) return { ok: false, error: 'key must be a workbench row key' };
  if (!isAttentionAction(action)) return { ok: false, error: 'action is not an attention action' };
  const answered = [decision, answers, actionId].filter((answer) => answer !== undefined).length;
  if (action.kind === 'quarantine')
    return answered
      ? { ok: false, error: 'a quarantine action takes no answer' }
      : { ok: true, value: { key, action } };
  if (answered !== 1) return { ok: false, error: 'give exactly one answer' };
  if (action.kind !== 'native-request')
    return typeof actionId === 'string' && actionId
      ? { ok: true, value: { key, action, actionId } }
      : { ok: false, error: 'a run decision takes an actionId' };
  if (decision === 'approve' || decision === 'deny')
    return { ok: true, value: { key, action, decision } };
  if (!isAnswers(answers))
    return { ok: false, error: 'a native request takes approve, deny or answers' };
  return { ok: true, value: { key, action, answers } };
}

function isAnswers(value: unknown): value is Record<string, string[]> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (entry) => Array.isArray(entry) && entry.every((answer) => typeof answer === 'string'),
    )
  );
}
