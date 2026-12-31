// ADR-079 session-links: one durable JSON record per session (source of truth) and a derived,
// rebuildable node:sqlite index. Neither path ever opens a session `.journal` file.
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import {
  emptyNativeSessionWorkLinks,
  foldSessionSearchText,
  hierarchyAfterRename,
  isNativeSessionId,
  isNativeSessionTaskProgress,
  isSessionTmuxLink,
  type NativeSessionAutoOverflow,
  type NativeSessionCwdGit,
  type NativeSessionHierarchy,
  type NativeSessionLinkProjection,
  nativeSessionPrKey,
  type NativeSessionSearchState,
  type NativeSessionTaskProgress,
  nativeSessionTicketKey,
  type NativeSessionWorkLinks,
  normalizeNativeSessionCwdGit,
  normalizeNativeSessionObservableWork,
  parseSessionCardReceipts,
  type SessionCardReceipts,
  sessionSearchTier,
  type SessionTmuxLink,
  withDetectedGitLinks,
} from '@farmslot/protocol';

import type { ChildSettlement } from './child-settlement.js';
import { recordSolePrRepoHints, withVisibleLinks } from './session-links-projection.js';

/** A native session id is minted per execution node, so only the pair names a session. */
export interface SessionRef {
  executionNodeId: string;
  sessionId: string;
}

export interface SessionLinksRecord extends SessionRef {
  version: 1;
  /** Native owner principal; the only scope allowed to read, edit, or claim this session. */
  ownerPrincipalId: string;
  /** Audit only: the authenticated principal that launched it for a standalone owner. */
  requestedByPrincipalId?: string;
  hierarchy?: NativeSessionHierarchy;
  workLinks: NativeSessionWorkLinks;
  /** Repo and branch the owning host last detected for the session's cwd; fills unset links. */
  detectedGit?: NativeSessionCwdGit;
  /** Created from a listed session's detection; the session's launch has not linked it yet. */
  detectedOnly?: true;
  dismissedAutoLinks: string[];
  /** Auto links past a cap, never evicted, so an index rebuild restores all of them. */
  autoOverflow: NativeSessionAutoOverflow;
  title?: string;
  openingPromptSnippet?: string;
  /** Last state the gateway observed passing through a native route; never read from a host. */
  state?: NativeSessionSearchState;
  /** Last host execution generation observed for this native session. */
  generation?: string;
  /** Manually linked tmux panes; auto links are derived on read (ADR-080 A3.1). */
  tmuxLinks?: SessionTmuxLink[];
  /** Settled decision-card receipts by card key, in the order recorded. */
  cardReceipts?: SessionCardReceipts;
  /** Last progress the execution node reported for the attached task (ADR-080 A4.1). */
  task?: NativeSessionTaskProgress;
  /** Set on the worker of a lead-driven run (ADR-088). Every other run worker stays silent. */
  leadDriven?: { runId: string };
  /** Turn bookkeeping for telling the parent; never projected. */
  settlement?: ChildSettlement;
  updatedAt: string;
}

/**
 * Stored links with the host-detected repo and branch filling only unset fields. A fresh `cwdGit`
 * from the live row wins over the record's last detection; an unrecorded row gets bare links. A
 * record another owner holds never lends its detection to the live row.
 */
export function effectiveWorkLinks(
  record:
    | (Pick<SessionLinksRecord, 'workLinks' | 'detectedGit' | 'ownerPrincipalId'> &
        Partial<Pick<SessionLinksRecord, 'autoOverflow'>>)
    | undefined,
  live?: {
    workLinks?: NativeSessionWorkLinks;
    cwdGit?: NativeSessionCwdGit;
    ownerPrincipalId?: string;
  },
): NativeSessionWorkLinks | undefined {
  const sameOwner =
    live?.ownerPrincipalId === undefined || live.ownerPrincipalId === record?.ownerPrincipalId;
  const owned = sameOwner ? record : undefined;
  const stored = owned?.detectedGit;
  const storedLinks = owned && withVisibleLinks(owned);
  const prHints = recordSolePrRepoHints(owned);
  // Host rows and stored records are both re-checked: a malformed value never reaches a link.
  const detected =
    normalizeNativeSessionCwdGit(live?.cwdGit) ?? normalizeNativeSessionCwdGit(stored);
  const links =
    storedLinks ?? live?.workLinks ?? (detected ? emptyNativeSessionWorkLinks() : undefined);
  return links && withDetectedGitLinks(links, detected, prHints);
}

/** Host rows cross a trust boundary: a malformed `cwdGit` is dropped before use or storage. */
export function withCheckedCwdGit<T extends { cwdGit?: NativeSessionCwdGit }>(session: T): T {
  return session.cwdGit === undefined
    ? session
    : { ...session, cwdGit: normalizeNativeSessionCwdGit(session.cwdGit) };
}

/** The same boundary for every host-detected field of a row a client receives. */
export function withCheckedHostFields<
  T extends Pick<
    NativeSessionLinkProjection,
    'cwdGit' | 'observableWork' | 'observableWorkGuidance'
  >,
>(session: T): T {
  const checked = withCheckedCwdGit(session);
  if (checked.observableWork === undefined && checked.observableWorkGuidance === undefined)
    return checked;
  return {
    ...checked,
    observableWork: normalizeNativeSessionObservableWork(checked.observableWork),
    observableWorkGuidance: checked.observableWorkGuidance === true ? true : undefined,
  };
}

/** A list recorded the session before the launch that owns it returned: the launch links win. */
export function launchIntoDetectedRecord(
  existing: SessionLinksRecord,
  session: { ownerPrincipalId: string; generation?: string },
  init: Partial<Pick<SessionLinksRecord, 'hierarchy' | 'workLinks' | 'requestedByPrincipalId'>>,
): SessionLinksRecord {
  const { detectedOnly: _detectedOnly, ...rest } = existing;
  return {
    ...rest,
    ...(init.requestedByPrincipalId && init.requestedByPrincipalId !== session.ownerPrincipalId
      ? { requestedByPrincipalId: init.requestedByPrincipalId }
      : {}),
    ...(init.hierarchy ? { hierarchy: init.hierarchy } : {}),
    ...(init.workLinks ? { workLinks: init.workLinks } : {}),
    ...(session.generation ? { generation: session.generation } : {}),
  };
}

/** The record under its new name; a cleared name leaves the lane label as it was. */
export function renamedRecord(
  { title: _previous, ...rest }: SessionLinksRecord,
  name: string | undefined,
): SessionLinksRecord {
  return {
    ...rest,
    ...(name ? { title: name } : {}),
    ...(name && rest.hierarchy ? { hierarchy: hierarchyAfterRename(rest.hierarchy) } : {}),
    updatedAt: new Date().toISOString(),
  };
}

const LINK_LISTS = ['prs', 'tickets', 'runIds', 'dropIds'] as const;

function isRecord(value: unknown): value is SessionLinksRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<SessionLinksRecord>;
  return (
    record.version === 1 &&
    isNativeSessionId(record.sessionId) &&
    typeof record.executionNodeId === 'string' &&
    typeof record.ownerPrincipalId === 'string' &&
    Array.isArray(record.dismissedAutoLinks) &&
    (record.tmuxLinks === undefined ||
      (Array.isArray(record.tmuxLinks) && record.tmuxLinks.every(isSessionTmuxLink))) &&
    (record.cardReceipts === undefined || parseSessionCardReceipts(record.cardReceipts).ok) &&
    (record.task === undefined || isNativeSessionTaskProgress(record.task)) &&
    LINK_LISTS.every(
      (kind) =>
        Array.isArray(record.workLinks?.[kind]) && Array.isArray(record.autoOverflow?.[kind]),
    )
  );
}

function refKey({ executionNodeId, sessionId }: SessionRef): string {
  return `${executionNodeId}\u0000${sessionId}`;
}

/** `<uuid>@<encoded node>.json`; the name is checked against the record it holds. */
function recordFile({ executionNodeId, sessionId }: SessionRef): string {
  return `${sessionId}@${encodeURIComponent(executionNodeId)}.json`;
}

export class SessionLinksStore {
  private records?: Map<string, SessionLinksRecord>;
  constructor(readonly dir: string) {}

  private load(): Map<string, SessionLinksRecord> {
    if (this.records) return this.records;
    const records = new Map<string, SessionLinksRecord>();
    const names = existsSync(this.dir) ? readdirSync(this.dir) : [];
    // Only `<uuid>@<node>.json` records are read; journals and temp files are never opened.
    for (const name of names) {
      if (!name.endsWith('.json') || !isNativeSessionId(name.slice(0, 36)) || name[36] !== '@')
        continue;
      const file = path.join(this.dir, name);
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (isRecord(parsed) && recordFile(parsed) === name) records.set(refKey(parsed), parsed);
        else console.warn(`[session-links] ignoring malformed record ${name}`);
      } catch (error) {
        // One unreadable record must not hide every other session's links.
        console.warn(`[session-links] ignoring unreadable record ${name}: ${String(error)}`);
      }
    }
    this.records = records;
    return records;
  }

  get(ref: SessionRef): SessionLinksRecord | undefined {
    return this.load().get(refKey(ref));
  }

  all(): SessionLinksRecord[] {
    return [...this.load().values()];
  }

  put(record: SessionLinksRecord): void {
    if (!isNativeSessionId(record.sessionId)) throw new Error('Invalid session-links session id');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Write-then-rename: a crash leaves the previous record or the new one, never a torn file.
    const file = path.join(this.dir, recordFile(record));
    const temp = path.join(this.dir, `.${record.sessionId}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    this.load().set(refKey(record), record);
  }
}

const SCHEMA_VERSION = 4;
const LINK_TABLES = ['session_prs', 'session_tickets', 'session_runs', 'session_drops'] as const;
// Normalized tables come first and stand alone; FTS is an optional accelerator on top of them.
const SCHEMA = `
CREATE TABLE sessions_meta(id INTEGER PRIMARY KEY, execution_node_id TEXT NOT NULL,
  session_id TEXT NOT NULL, owner_principal_id TEXT NOT NULL, parent_session_id TEXT,
  lane_label TEXT, title TEXT, opening_prompt_snippet TEXT, project TEXT, repo TEXT, branch TEXT,
  state TEXT, updated_at TEXT NOT NULL, UNIQUE(execution_node_id, session_id));
CREATE INDEX sessions_meta_parent ON sessions_meta(parent_session_id);
${LINK_TABLES.map(
  (table) => `CREATE TABLE ${table}(meta_id INTEGER NOT NULL, link_key TEXT NOT NULL, url TEXT,
  role TEXT, source TEXT NOT NULL, overflow INTEGER NOT NULL, PRIMARY KEY(meta_id, link_key));
CREATE INDEX ${table}_key ON ${table}(link_key);`,
).join('\n')}`;
// Rowid is the sessions_meta id, so an upsert or delete touches one FTS row by integer key.
const FTS_SCHEMA = `CREATE VIRTUAL TABLE sessions_fts USING fts5(title, lane_label,
  opening_prompt_snippet, branch, link_labels)`;

type LinkTable = (typeof LINK_TABLES)[number];
interface LinkRow {
  key: string;
  url?: string;
  role?: string;
  source: string;
}

export interface SessionLinksIndexOptions {
  /** Forces the LIKE fallback, as on Node builds whose SQLite lacks FTS5. */
  fts?: boolean;
}

function refRow(row: Record<string, unknown>): SessionRef {
  return { executionNodeId: String(row.execution_node_id), sessionId: String(row.session_id) };
}

/** Derived metadata index. Owns no manual edit or dismissal; `rebuild` restores it from records. */
export class SessionLinksIndex {
  private constructor(
    private readonly db: DatabaseSync,
    readonly ftsEnabled: boolean,
  ) {
    const text = (value: SQLInputValue) => (typeof value === 'string' ? value : '');
    // SQLite folds only ASCII and cannot share the clients' ranking, so search calls theirs.
    db.function('session_fold', { deterministic: true }, (value) =>
      foldSessionSearchText(text(value)),
    );
    db.function('session_search_tier', { deterministic: true }, (title, lane, terms) =>
      sessionSearchTier(text(title), text(lane), JSON.parse(text(terms)) as string[]),
    );
  }

  /**
   * Opens the index, recreating it when missing, outdated, or corrupt. `created` tells the caller
   * to rebuild from records.
   */
  static open(
    file: string,
    options: SessionLinksIndexOptions = {},
  ): { index: SessionLinksIndex; created: boolean } {
    const { DatabaseSync: Database } = process.getBuiltinModule('node:sqlite');
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const connect = () => {
      const db = new Database(file);
      db.exec('PRAGMA journal_mode = WAL');
      const row = db.prepare('PRAGMA user_version').get();
      if (row?.user_version === SCHEMA_VERSION) return { db, created: false };
      db.close();
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
      const fresh = new Database(file);
      fresh.exec('PRAGMA journal_mode = WAL');
      fresh.exec(SCHEMA);
      if (options.fts !== false) createFts(fresh);
      return { db: fresh, created: true };
    };
    let opened: { db: DatabaseSync; created: boolean };
    try {
      opened = connect();
    } catch (error) {
      // The index is derived state: a corrupt file is deleted and rebuilt from the records.
      console.warn(`[session-links] rebuilding unreadable index: ${String(error)}`);
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
      opened = connect();
    }
    const fts = opened.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions_fts'")
      .get();
    return { index: new SessionLinksIndex(opened.db, Boolean(fts)), created: opened.created };
  }

  close(): void {
    this.db.close();
  }

  private transaction(run: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Rewrites every row of one session from its record, overflow included, by integer key. */
  private write(record: SessionLinksRecord): void {
    const links = withDetectedGitLinks(
      record.workLinks,
      normalizeNativeSessionCwdGit(record.detectedGit),
      record.autoOverflow.prs,
    );
    const meta = this.db
      .prepare(
        `INSERT INTO sessions_meta(execution_node_id, session_id, owner_principal_id,
          parent_session_id, lane_label, title, opening_prompt_snippet, project, repo, branch,
          state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(execution_node_id, session_id) DO UPDATE SET
          owner_principal_id = excluded.owner_principal_id,
          parent_session_id = excluded.parent_session_id, lane_label = excluded.lane_label,
          title = excluded.title, opening_prompt_snippet = excluded.opening_prompt_snippet,
          project = excluded.project, repo = excluded.repo, branch = excluded.branch,
          state = excluded.state, updated_at = excluded.updated_at
        RETURNING id`,
      )
      .get(
        record.executionNodeId,
        record.sessionId,
        record.ownerPrincipalId,
        record.hierarchy?.parentSessionId ?? null,
        record.hierarchy?.laneLabel ?? null,
        record.title ?? null,
        record.openingPromptSnippet ?? null,
        links.project ?? null,
        links.repo ?? null,
        links.branch ?? null,
        record.state ?? null,
        record.updatedAt,
      );
    const id = Number(meta?.id);
    const listed = linkRows(links);
    const parked = linkRows({ ...emptyNativeSessionWorkLinks(), ...record.autoOverflow });
    for (const table of LINK_TABLES) {
      this.db.prepare(`DELETE FROM ${table} WHERE meta_id = ?`).run(id);
      const insert = this.db.prepare(`INSERT OR IGNORE INTO ${table} VALUES (?, ?, ?, ?, ?, ?)`);
      for (const [rows, overflow] of [
        [listed[table], 0],
        [parked[table], 1],
      ] as const)
        for (const row of rows)
          insert.run(id, row.key, row.url ?? null, row.role ?? null, row.source, overflow);
    }
    if (!this.ftsEnabled) return;
    // Every listed and parked link is searchable, so overflow attribution stays reachable.
    const labels = [listed, parked].flatMap((rows) =>
      LINK_TABLES.flatMap((table) => rows[table].map((row) => row.key)),
    );
    this.db.prepare('DELETE FROM sessions_fts WHERE rowid = ?').run(id);
    this.db
      .prepare(
        'INSERT INTO sessions_fts(rowid, title, lane_label, opening_prompt_snippet, branch, link_labels) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        record.title ?? '',
        record.hierarchy?.laneLabel ?? '',
        record.openingPromptSnippet ?? '',
        links.branch ?? '',
        labels.join(' '),
      );
  }

  upsert(record: SessionLinksRecord): void {
    this.transaction(() => this.write(record));
  }

  /** Replace the whole index from durable records. */
  rebuild(records: readonly SessionLinksRecord[]): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM sessions_meta');
      if (this.ftsEnabled) this.db.exec('DELETE FROM sessions_fts');
      for (const table of LINK_TABLES) this.db.exec(`DELETE FROM ${table}`);
      for (const record of records) this.write(record);
      // Stamp version inside the rebuild transaction so an interrupted rebuild retries on restart.
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  sessionsLinkedTo(table: LinkTable, key: string): SessionRef[] {
    return this.db
      .prepare(
        `SELECT m.execution_node_id, m.session_id FROM ${table} l
          JOIN sessions_meta m ON m.id = l.meta_id WHERE l.link_key = ?
          ORDER BY m.execution_node_id, m.session_id`,
      )
      .all(key)
      .map(refRow);
  }

  linkKeys(table: LinkTable, ref: SessionRef): string[] {
    return this.db
      .prepare(
        `SELECT l.link_key FROM ${table} l JOIN sessions_meta m ON m.id = l.meta_id
          WHERE m.execution_node_id = ? AND m.session_id = ? ORDER BY l.link_key`,
      )
      .all(ref.executionNodeId, ref.sessionId)
      .map((row) => String(row.link_key));
  }

  /** Read-only statement built by `session-links-search.ts`; values are always bound, never inlined. */
  select(sql: string, params: Record<string, SQLInputValue>): Record<string, unknown>[] {
    return this.db.prepare(sql).all(params);
  }
}

/** SQLite builds without the fts5 module keep the normalized index and search with LIKE. */
function createFts(db: DatabaseSync): void {
  try {
    db.exec(FTS_SCHEMA);
  } catch (error) {
    if (!/no such module: fts5/.test(String(error))) throw error;
    console.warn('[session-links] SQLite has no FTS5; session search falls back to LIKE');
  }
}

function linkRows(links: NativeSessionWorkLinks): Record<LinkTable, LinkRow[]> {
  return {
    session_prs: links.prs.map((pr) => ({
      key: nativeSessionPrKey(pr),
      url: pr.url,
      ...(pr.role ? { role: pr.role } : {}),
      source: pr.source,
    })),
    session_tickets: links.tickets.map((ticket) => ({
      key: nativeSessionTicketKey(ticket),
      ...(ticket.url ? { url: ticket.url } : {}),
      source: ticket.source,
    })),
    session_runs: links.runIds.map((id) => ({ key: id, source: 'record' })),
    session_drops: links.dropIds.map((id) => ({ key: id, source: 'record' })),
  };
}
