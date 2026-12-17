// ADR-079 gateway owner of session hierarchy and work links: records, index, projection, hooks.
import path from 'node:path';

import {
  type DropPushResult,
  emptyNativeSessionWorkLinks,
  mergeNativeSessionAutoLinks,
  type MonitoredPRIdentity,
  NATIVE_SESSION_OPENING_PROMPT_SNIPPET_MAX,
  type NativeSessionAttributionClaim,
  type NativeSessionHierarchy,
  type NativeSessionInfo,
  type NativeSessionSummary,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  parseNativeSessionAttributionClaim,
  type Principal,
  type Run,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import { dropPush } from '../methods/clip.js';

import {
  SessionLinksIndex,
  type SessionLinksRecord,
  SessionLinksStore,
} from './session-links-store.js';

interface SessionLinksRuntime {
  dir: string;
  store: SessionLinksStore;
  index: SessionLinksIndex | null;
}

let runtime: SessionLinksRuntime | undefined;
let dirOverride: string | undefined;

function resolveDir(): string {
  if (dirOverride) return dirOverride;
  if (isGatewayTestProcess(process.env, process.argv))
    return isolatedTestPath('farmslot-native-session-links');
  // Beside the native host state, never inside it: the host owns state/native-sessions.
  const { nativeSessions } = currentFarmPaths('gateway').state;
  return path.join(path.dirname(nativeSessions), 'native-session-links');
}

function openIndex(file: string, store: SessionLinksStore): SessionLinksIndex | null {
  let opened: ReturnType<typeof SessionLinksIndex.open>;
  try {
    opened = SessionLinksIndex.open(file);
  } catch (error) {
    // node:sqlite is unflagged from Node 22.13. Records stay authoritative without the index.
    console.warn(`[session-links] metadata index unavailable: ${String(error)}`);
    return null;
  }
  if (opened.created) opened.index.rebuild(store.all());
  return opened.index;
}

export function sessionLinks(): SessionLinksRuntime {
  const dir = resolveDir();
  if (runtime?.dir === dir) return runtime;
  runtime?.index?.close();
  const store = new SessionLinksStore(path.join(dir, 'records'));
  runtime = { dir, store, index: openIndex(path.join(dir, 'index.sqlite'), store) };
  return runtime;
}

export function setSessionLinksDirForTests(dir: string | undefined): void {
  runtime?.index?.close();
  runtime = undefined;
  dirOverride = dir;
}

export function saveSessionLinks(record: SessionLinksRecord): void {
  const { store, index } = sessionLinks();
  store.put(record);
  index?.upsert(record);
}

/** First writer wins, so an idempotent ensure or resume keeps the original parent and links. */
export function ensureSessionLinksRecord(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'ownerPrincipalId' | 'name'>,
  init: {
    hierarchy?: NativeSessionHierarchy;
    workLinks?: NativeSessionWorkLinks;
    requestedByPrincipalId?: string;
  } = {},
): SessionLinksRecord {
  const existing = sessionLinks().store.get(session.id);
  if (existing) return existing;
  const record: SessionLinksRecord = {
    version: 1,
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    ownerPrincipalId: session.ownerPrincipalId,
    ...(init.requestedByPrincipalId && init.requestedByPrincipalId !== session.ownerPrincipalId
      ? { requestedByPrincipalId: init.requestedByPrincipalId }
      : {}),
    ...(init.hierarchy ? { hierarchy: init.hierarchy } : {}),
    workLinks: init.workLinks ?? emptyNativeSessionWorkLinks(),
    dismissedAutoLinks: [],
    ...(session.name ? { title: session.name } : {}),
    updatedAt: new Date().toISOString(),
  };
  saveSessionLinks(record);
  return record;
}

/** Projects compact links onto a session row from the record map: O(1), no journal reads. */
export function decorateNativeSession<T extends { id: string }>(session: T): T {
  const record = sessionLinks().store.get(session.id);
  if (!record) return session;
  return {
    ...session,
    ...(record.hierarchy ? { hierarchy: record.hierarchy } : {}),
    workLinks: record.workLinks,
    ...(record.openingPromptSnippet ? { openingPromptSnippet: record.openingPromptSnippet } : {}),
  };
}

export function decorateNativeResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  if ('session' in result && result.session && typeof result.session === 'object')
    return { ...result, session: decorateNativeSession(result.session as { id: string }) };
  if ('sessions' in result && Array.isArray(result.sessions))
    return { ...result, sessions: result.sessions.map(decorateNativeSession) };
  return result;
}

export function noteSessionTitle(sessionId: string, title: string | undefined): void {
  const record = sessionLinks().store.get(sessionId);
  if (!record || record.title === title) return;
  const { title: _previous, ...rest } = record;
  saveSessionLinks({ ...rest, ...(title ? { title } : {}), updatedAt: new Date().toISOString() });
}

/** Captured once at the send site, capped; transcripts are never re-read to index it. */
export function noteOpeningPrompt(sessionId: string, text: unknown): void {
  const record = sessionLinks().store.get(sessionId);
  if (!record || record.openingPromptSnippet || typeof text !== 'string' || !text.trim()) return;
  saveSessionLinks({
    ...record,
    openingPromptSnippet: text.trim().slice(0, NATIVE_SESSION_OPENING_PROMPT_SNIPPET_MAX),
    updatedAt: new Date().toISOString(),
  });
}

/** Structured hook entry point; dismissed identities stay dismissed. Returns false if unknown. */
export function attachAutoLinks(sessionId: string, add: NativeSessionWorkLinksInput): boolean {
  const { store, index } = sessionLinks();
  const record = store.get(sessionId);
  if (!record) return false;
  const merged = mergeNativeSessionAutoLinks(record, add, new Date().toISOString());
  saveSessionLinks({
    ...record,
    workLinks: merged.workLinks,
    dismissedAutoLinks: merged.dismissedAutoLinks,
    updatedAt: new Date().toISOString(),
  });
  if (Object.values(merged.overflow).some((items) => Array.isArray(items) && items.length))
    index?.addOverflow(sessionId, merged.overflow);
  return true;
}

/** PR publication hook: every session that started the run gains the PR as `created`. */
export function attachRunPublication(runId: string, pr: MonitoredPRIdentity): void {
  const { store, index } = sessionLinks();
  const sessionIds =
    index?.sessionsLinkedTo('session_runs', runId) ??
    store
      .all()
      .filter((record) => record.workLinks.runIds.includes(runId))
      .map((record) => record.sessionId);
  const url = `https://${pr.host}/${pr.repo}/pull/${pr.number}`;
  for (const sessionId of sessionIds)
    attachAutoLinks(sessionId, { prs: [{ ...pr, url, role: 'created' }] });
}

/**
 * ADR-051 check of an advisory `(sessionId, executionNodeId)` claim against the authenticated
 * principal. A claim on another principal's session fails closed; an unknown session is reported
 * unverified and never linked.
 */
export function verifySessionClaim(
  principal: Pick<Principal, 'id'>,
  claim: NativeSessionAttributionClaim,
): { verified: boolean } {
  const record = sessionLinks().store.get(claim.sessionId);
  if (!record) return { verified: false };
  if (
    record.executionNodeId !== claim.executionNodeId ||
    (record.ownerPrincipalId !== principal.id && record.requestedByPrincipalId !== principal.id)
  )
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Claimed native session does not belong to the authenticated principal',
    );
  return { verified: true };
}

/**
 * Fails closed on an unknown parent or one outside the caller's principal scope (ADR-051). A
 * parent without a record yet is checked against the owner's own session inventory.
 */
export async function assertParentInScope(
  hierarchy: NativeSessionHierarchy,
  ownerFor: (executionNodeId: string) => string,
  listOwned: (executionNodeId: string) => Promise<readonly NativeSessionSummary[]>,
  childSessionId?: unknown,
): Promise<void> {
  if (hierarchy.parentSessionId === childSessionId)
    throw new GatewayMethodError('INVALID_PARAMS', 'A session cannot be its own parent');
  const node = hierarchy.parentExecutionNodeId ?? 'local';
  const owner = ownerFor(node);
  const record = sessionLinks().store.get(hierarchy.parentSessionId);
  if (record) {
    if (record.ownerPrincipalId !== owner || record.executionNodeId !== node)
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Parent session is outside the caller principal scope',
      );
    return;
  }
  const parent = (await listOwned(node)).find(
    (session) => session.id === hierarchy.parentSessionId && session.executionNodeId === node,
  );
  if (!parent || parent.ownerPrincipalId !== owner)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `Unknown parent session ${hierarchy.parentSessionId} on ${node}`,
    );
  ensureSessionLinksRecord(parent);
}

// Principal-checked session attribution for `drop.push` and `run.create`.
interface ClaimedParams {
  params: unknown;
  claim?: NativeSessionAttributionClaim;
}

/** Splits the advisory claim from the payload; the stored work never carries it. */
function takeClaim(value: unknown): ClaimedParams {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('nativeSession' in value))
    return { params: value };
  const { nativeSession, ...params } = value as Record<string, unknown>;
  const claim = parseNativeSessionAttributionClaim(nativeSession);
  if (!claim.ok) throw new GatewayMethodError('INVALID_PARAMS', claim.error);
  return { params, ...(claim.value ? { claim: claim.value } : {}) };
}

/**
 * The authenticated principal is resolved by the route before this runs and is the drop's
 * `principalId`; the session claim is checked against it and only then linked to the session.
 */
export function attributedDropPush(principal: Principal, value: unknown): DropPushResult {
  const { params, claim } = takeClaim(value);
  const verified = claim ? verifySessionClaim(principal, claim).verified : false;
  const result = dropPush(principal, params);
  if (!claim) return result;
  if (verified) attachAutoLinks(claim.sessionId, { dropIds: [result.drop.id] });
  return { ...result, nativeSession: { ...claim, verified } };
}

/** Wraps run creation: rejects a cross-principal claim before the run exists. */
export async function withRunSessionAttribution(
  principal: Principal | undefined,
  value: unknown,
  create: (params: unknown) => Promise<unknown>,
): Promise<unknown> {
  const { params, claim } = takeClaim(value);
  if (claim && !principal)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Session attribution needs an authenticated caller',
    );
  const verified = claim && principal ? verifySessionClaim(principal, claim).verified : false;
  const result = await create(params);
  const run = (result as { run?: Run } | undefined)?.run;
  if (claim && verified && run?.id)
    attachAutoLinks(claim.sessionId, {
      runIds: [run.id],
      project: run.project,
      familyId: run.familyId,
      ...(run.branch ? { branch: run.branch } : {}),
    });
  return result;
}
