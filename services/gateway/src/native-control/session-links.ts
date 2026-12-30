// ADR-079 gateway owner of session hierarchy and work links: records, index, projection, hooks.
import path from 'node:path';

import {
  type DropPushResult,
  emptyNativeSessionWorkLinks,
  mergeNativeSessionAutoLinks,
  Methods,
  type MonitoredPRIdentity,
  NATIVE_SESSION_OPENING_PROMPT_SNIPPET_MAX,
  type NativeSessionAttributionClaim,
  type NativeSessionHierarchy,
  type NativeSessionInfo,
  type NativeSessionLinkProjection,
  nativeSessionSearchState,
  type NativeSessionSummary,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  parseGitHubPrWorkLinkFromUrl,
  parseNativeSessionAttributionClaim,
  type Principal,
  type Run,
  type RunOrigin,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import { dropPush } from '../methods/clip.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { isStandaloneAdmin, nativeRouteOwner } from '../security/native-standalone.js';
import { observeWorkGraphSessionState } from '../work-graph/session-nodes.js';

import { autoLinksChanged, projectRecordRepos } from './session-links-projection.js';
import {
  effectiveWorkLinks,
  launchIntoDetectedRecord,
  renamedRecord,
  SessionLinksIndex,
  type SessionLinksRecord,
  SessionLinksStore,
  type SessionRef,
  withCheckedHostFields,
} from './session-links-store.js';
import { boundListedSessions } from './session-list-bounds.js';
import { newSessionPrs, type SessionPrEvidence } from './session-prs.js';

interface SessionLinksRuntime {
  dir: string;
  store: SessionLinksStore;
  index: SessionLinksIndex | null;
}

let runtime: SessionLinksRuntime | undefined;
let dirOverride: string | undefined;
let sessionLinksVersion = 0;
const sessionLinksSavedListeners = new Set<(record: SessionLinksRecord) => void>();

export function sessionLinksRevision(): number {
  return sessionLinksVersion;
}

/** Internal observer hook for derived projections (e.g. `#sessions` workbench invalidation). */
export function onSessionLinksSaved(listener: (record: SessionLinksRecord) => void): () => void {
  sessionLinksSavedListeners.add(listener);
  return () => {
    sessionLinksSavedListeners.delete(listener);
  };
}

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
  sessionLinksVersion += 1;
  for (const listener of [...sessionLinksSavedListeners]) listener(record);
}

/** First writer wins, so an idempotent ensure or resume keeps the original parent and links. */
export function ensureSessionLinksRecord(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'ownerPrincipalId' | 'name'> &
    Partial<Pick<NativeSessionInfo, 'state' | 'generation'>>,
  init: {
    hierarchy?: NativeSessionHierarchy;
    workLinks?: NativeSessionWorkLinks;
    requestedByPrincipalId?: string;
  } = {},
): SessionLinksRecord {
  const existing = sessionLinks().store.get({
    executionNodeId: session.executionNodeId,
    sessionId: session.id,
  });
  if (existing?.detectedOnly) {
    const launched = launchIntoDetectedRecord(existing, session, init);
    saveSessionLinks(launched);
    return launched;
  }
  if (existing) {
    if (session.generation && existing.generation !== session.generation) {
      const updated = { ...existing, generation: session.generation };
      saveSessionLinks(updated);
      return updated;
    }
    return existing;
  }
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
    autoOverflow: emptyNativeSessionWorkLinks(),
    ...(session.name ? { title: session.name } : {}),
    ...(session.state ? { state: nativeSessionSearchState(session.state) } : {}),
    ...(session.generation ? { generation: session.generation } : {}),
    updatedAt: new Date().toISOString(),
  };
  saveSessionLinks(record);
  return record;
}

export type SessionRow = SessionPrEvidence & {
  id: string;
  executionNodeId?: string;
  ownerPrincipalId?: string;
  state?: NativeSessionInfo['state'];
  generation?: string;
  name?: string;
  workerManaged?: boolean;
};

/** The record for a session row, only when the row's node and owner both match it. */
function ownedRecord(ref: SessionRef, owner: string | undefined): SessionLinksRecord | undefined {
  const record = sessionLinks().store.get(ref);
  return record && record.ownerPrincipalId === owner ? record : undefined;
}

function rowRecord(session: SessionRow): SessionLinksRecord | undefined {
  const ref = { executionNodeId: session.executionNodeId ?? 'local', sessionId: session.id };
  return ownedRecord(ref, session.ownerPrincipalId);
}

/** Projects compact links onto a session row from the record map: O(1), no journal reads. */
export function decorateNativeSession<T extends SessionRow>(
  session: T,
): T & Partial<Omit<NativeSessionLinkProjection, 'cwdGit'>> {
  const record = rowRecord(session);
  // Unrecorded sessions still group by the repo their own host detected.
  const workLinks = effectiveWorkLinks(record, session);
  const { secondaryRepos, secondaryRepoCount, prCount } = projectRecordRepos(record, workLinks);
  const extra = {
    ...(workLinks ? { workLinks } : {}),
    ...(secondaryRepos.length ? { secondaryRepos } : {}),
    ...(secondaryRepoCount ? { secondaryRepoCount } : {}),
    ...(workLinks && prCount > workLinks.prs.length ? { prCount } : {}),
  };
  if (!record) return Object.keys(extra).length ? { ...session, ...extra } : session;
  return {
    ...session,
    ...(record.hierarchy ? { hierarchy: record.hierarchy } : {}),
    ...extra,
    ...(record.openingPromptSnippet ? { openingPromptSnippet: record.openingPromptSnippet } : {}),
  };
}

/**
 * Records the state bucket a routed result or a confirmed lifecycle transition shows, so `state:`
 * search reads it from the index and never asks a host. Written only when the bucket changes, and
 * keeps `updatedAt` so observing an old session never moves it up the results.
 */
export function noteSessionState(session: SessionRow): void {
  noteDetectedGit(session);
  noteCreatedPrs(session);
  if (!session.state && !session.generation) return;
  if (session.state) observeWorkGraphSessionState(session);
  const record = rowRecord(session);
  if (!record) return;
  const nextState = session.state ? nativeSessionSearchState(session.state) : record.state;
  const nextGeneration = session.generation ?? record.generation;
  if (record.state !== nextState || record.generation !== nextGeneration) {
    saveSessionLinks({
      ...record,
      ...(nextState ? { state: nextState } : {}),
      ...(nextGeneration ? { generation: nextGeneration } : {}),
    });
  }
}

/**
 * Keeps the host-detected repo and branch on the record, apart from explicit links, so `repo:` and
 * `branch:` search find sessions that never set them. Written only on change, keeping `updatedAt`.
 */
function noteDetectedGit(session: SessionRow): void {
  const detected = session.cwdGit;
  const record = detected && rowRecord(session);
  const { repo, branch } = record?.detectedGit ?? {};
  if (!record || (repo === detected.repo && branch === detected.branch)) return;
  saveSessionLinks({ ...record, detectedGit: detected });
}

function noteCreatedPrs(session: SessionRow): void {
  const record = rowRecord(session);
  const prs = newSessionPrs(record, session);
  if (record && prs.length) attachAutoLinks(record, { prs });
}

/** A close the caller's native host confirmed for this owner's local session. */
export function noteSessionClosed(ownerPrincipalId: string, id: string): void {
  noteSessionState({ id, executionNodeId: 'local', ownerPrincipalId, state: 'closed' });
}

export function decorateNativeResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  if ('session' in result && result.session && typeof result.session === 'object') {
    const session = withCheckedHostFields(result.session as SessionRow);
    noteSessionState(session);
    const { cardReceipts } = rowRecord(session) ?? {};
    return {
      ...result,
      session: { ...decorateNativeSession(session), ...(cardReceipts ? { cardReceipts } : {}) },
    };
  }
  if ('sessions' in result && Array.isArray(result.sessions)) {
    const sessions = (result.sessions as SessionRow[]).map(withCheckedHostFields);
    for (const session of sessions) noteSessionState(session);
    return { ...result, sessions: boundListedSessions(sessions.map(decorateNativeSession)) };
  }
  return result;
}

export function noteSessionTitle(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'ownerPrincipalId' | 'name'>,
): void {
  const ref = { executionNodeId: session.executionNodeId, sessionId: session.id };
  const record = ownedRecord(ref, session.ownerPrincipalId);
  if (!record || record.title === session.name) return;
  saveSessionLinks(renamedRecord(record, session.name));
}

/** Captured once at the send site, capped; transcripts are never re-read to index it. */
export function noteOpeningPrompt(ref: SessionRef, owner: string, text: unknown): void {
  const record = ownedRecord(ref, owner);
  if (!record || record.openingPromptSnippet || typeof text !== 'string' || !text.trim()) return;
  saveSessionLinks({
    ...record,
    openingPromptSnippet: text.trim().slice(0, NATIVE_SESSION_OPENING_PROMPT_SNIPPET_MAX),
    updatedAt: new Date().toISOString(),
  });
}

/** Structured hook entry point; dismissed identities stay dismissed. Returns false if unknown. */
export function attachAutoLinks(ref: SessionRef, add: NativeSessionWorkLinksInput): boolean {
  const record = sessionLinks().store.get(ref);
  if (!record) return false;
  const at = new Date().toISOString();
  const merged = mergeNativeSessionAutoLinks(record, add, at);
  if (!autoLinksChanged(record, merged)) return true;
  saveSessionLinks({ ...record, ...merged, updatedAt: at });
  return true;
}

/** Post-commit hook: the work already exists durably, so a link failure only warns. */
export function attachAfterCommit(ref: SessionRef, add: NativeSessionWorkLinksInput): void {
  try {
    attachAutoLinks(ref, add);
  } catch (error) {
    // Links are a derived projection; the committed run or drop stays valid without them.
    console.warn(`[session-links] could not link ${ref.sessionId}: ${String(error)}`);
  }
}

/** PR publication hook: every session that started the run gains the PR as `created`. */
export function attachRunPublication(runId: string, pr: MonitoredPRIdentity): void {
  const { store, index } = sessionLinks();
  const refs =
    index?.sessionsLinkedTo('session_runs', runId) ??
    store.all().filter((record) => record.workLinks.runIds.includes(runId));
  const url = `https://${pr.host}/${pr.repo}/pull/${pr.number}`;
  for (const ref of refs) attachAutoLinks(ref, { prs: [{ ...pr, url, role: 'created' }] });
}

/**
 * ADR-051 check of an advisory `(sessionId, executionNodeId)` claim against the principal's
 * current native ownership, as `native.session.links.update` resolves it (generation zero, or an
 * admin's standalone owner). Who launched the session grants nothing. A claim on another scope
 * fails closed; an unknown session is reported unverified and never linked.
 */
export function verifySessionClaim(
  principal: Principal,
  claim: NativeSessionAttributionClaim,
): { verified: boolean } {
  const record = sessionLinks().store.get(claim);
  if (!record) return { verified: false };
  const owner = nativeRouteOwner(principal, claim.executionNodeId);
  if (
    record.ownerPrincipalId !== owner ||
    (!isStandaloneAdmin(principal) && owner !== principal.id)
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
  const record = sessionLinks().store.get({
    executionNodeId: node,
    sessionId: hierarchy.parentSessionId,
  });
  if (record) {
    if (record.ownerPrincipalId !== owner)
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
export function takeClaim(value: unknown): ClaimedParams {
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
  if (verified) {
    const pr =
      result.drop.kind === 'link' ? parseGitHubPrWorkLinkFromUrl(result.drop.text) : undefined;
    attachAfterCommit(claim, { dropIds: [result.drop.id], ...(pr ? { prs: [pr] } : {}) });
  }
  return { ...result, nativeSession: { ...claim, verified } };
}

const UNAVAILABLE_SESSION_ERROR_CODES = new Set([
  'NATIVE_SOURCE_UNAVAILABLE',
  'NATIVE_SESSION_NOT_FOUND',
  'NOT_FOUND',
]);

async function resolveVerifiedSessionGeneration(
  principal: Principal,
  claim: NativeSessionAttributionClaim,
  record: SessionLinksRecord | undefined,
): Promise<string | undefined> {
  const stored = record?.generation?.trim();
  if (stored) return stored;
  const owner = nativeRouteOwner(principal, claim.executionNodeId);
  try {
    const inspected = (await routeNativeExecution(owner, Methods.NATIVE_SESSION_READ, {
      executionNodeId: claim.executionNodeId,
      sessionId: claim.sessionId,
      limit: 1,
    })) as { session?: { generation?: unknown } } | undefined;
    const live =
      typeof inspected?.session?.generation === 'string' ? inspected.session.generation.trim() : '';
    if (!live) return undefined;
    // Re-read the current durable record synchronously after awaiting the host so concurrent link edits survive.
    const latest = sessionLinks().store.get(claim);
    if (latest && latest.ownerPrincipalId === owner && !latest.generation) {
      saveSessionLinks({ ...latest, generation: live });
    }
    return live;
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : '';
    if (UNAVAILABLE_SESSION_ERROR_CODES.has(code)) {
      // Pre-upgrade record whose native session is not currently reachable cannot prove a generation.
      return undefined;
    }
    throw error;
  }
}

/** Wraps run creation: rejects a cross-principal claim before the run exists and stamps verified Run.origin. */
export async function withRunSessionAttribution(
  principal: Principal | undefined,
  value: unknown,
  create: (params: unknown, origin?: RunOrigin) => Promise<unknown>,
): Promise<unknown> {
  const { params, claim } = takeClaim(value);
  if (claim && !principal)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Session attribution needs an authenticated caller',
    );
  const verified = claim && principal ? verifySessionClaim(principal, claim).verified : false;
  const record = claim && verified ? sessionLinks().store.get(claim) : undefined;
  const sessionGeneration =
    claim && principal && verified
      ? await resolveVerifiedSessionGeneration(principal, claim, record)
      : undefined;
  const origin: RunOrigin | undefined =
    claim && principal && verified && sessionGeneration
      ? {
          executionNodeId: claim.executionNodeId,
          sessionId: claim.sessionId,
          sessionGeneration,
          principalId: principal.id,
          verifiedAt: new Date().toISOString(),
        }
      : undefined;
  const result = await create(params, origin);
  const run = (result as { run?: Run } | undefined)?.run;
  if (claim && verified && run?.id)
    attachAfterCommit(claim, {
      runIds: [run.id],
      project: run.project,
      familyId: run.familyId,
      ...(run.branch ? { branch: run.branch } : {}),
    });
  return result;
}
