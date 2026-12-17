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
import type { DatabaseSync } from 'node:sqlite';

import {
  isNativeSessionId,
  type NativeSessionHierarchy,
  nativeSessionPrKey,
  nativeSessionTicketKey,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
} from '@farmslot/protocol';

export interface SessionLinksRecord {
  version: 1;
  sessionId: string;
  executionNodeId: string;
  /** Native owner principal; the only scope allowed to edit or claim this session. */
  ownerPrincipalId: string;
  /** Authenticated principal that launched it, when an admin acted for a standalone owner. */
  requestedByPrincipalId?: string;
  hierarchy?: NativeSessionHierarchy;
  workLinks: NativeSessionWorkLinks;
  dismissedAutoLinks: string[];
  title?: string;
  openingPromptSnippet?: string;
  updatedAt: string;
}

function isRecord(value: unknown): value is SessionLinksRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<SessionLinksRecord>;
  return (
    record.version === 1 &&
    isNativeSessionId(record.sessionId) &&
    typeof record.executionNodeId === 'string' &&
    typeof record.ownerPrincipalId === 'string' &&
    Array.isArray(record.dismissedAutoLinks) &&
    Array.isArray(record.workLinks?.prs) &&
    Array.isArray(record.workLinks?.tickets) &&
    Array.isArray(record.workLinks?.runIds) &&
    Array.isArray(record.workLinks?.dropIds)
  );
}

export class SessionLinksStore {
  private records?: Map<string, SessionLinksRecord>;
  constructor(readonly dir: string) {}

  private load(): Map<string, SessionLinksRecord> {
    if (this.records) return this.records;
    const records = new Map<string, SessionLinksRecord>();
    const names = existsSync(this.dir) ? readdirSync(this.dir) : [];
    // Only `<uuid>.json` records are read; journals and temp files are never opened.
    for (const name of names) {
      if (!name.endsWith('.json') || !isNativeSessionId(name.slice(0, -5))) continue;
      const file = path.join(this.dir, name);
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (isRecord(parsed)) records.set(parsed.sessionId, parsed);
        else console.warn(`[session-links] ignoring malformed record ${name}`);
      } catch (error) {
        // One unreadable record must not hide every other session's links.
        console.warn(`[session-links] ignoring unreadable record ${name}: ${String(error)}`);
      }
    }
    this.records = records;
    return records;
  }

  get(sessionId: string): SessionLinksRecord | undefined {
    return this.load().get(sessionId);
  }

  all(): SessionLinksRecord[] {
    return [...this.load().values()];
  }

  put(record: SessionLinksRecord): void {
    if (!isNativeSessionId(record.sessionId)) throw new Error('Invalid session-links session id');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Write-then-rename: a crash leaves the previous record or the new one, never a torn file.
    const file = path.join(this.dir, `${record.sessionId}.json`);
    const temp = path.join(this.dir, `.${record.sessionId}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    this.load().set(record.sessionId, record);
  }
}

const SCHEMA_VERSION = 1;
const LINK_TABLES = ['session_prs', 'session_tickets', 'session_runs', 'session_drops'] as const;
const LINK_COLUMNS = `(session_id TEXT NOT NULL, link_key TEXT NOT NULL, url TEXT, role TEXT,
  source TEXT NOT NULL, overflow INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session_id, link_key))`;
const SCHEMA = `
CREATE TABLE sessions_meta(session_id TEXT PRIMARY KEY, execution_node_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL, parent_session_id TEXT, lane_label TEXT, title TEXT,
  opening_prompt_snippet TEXT, project TEXT, repo TEXT, branch TEXT, updated_at TEXT NOT NULL);
CREATE INDEX sessions_meta_parent ON sessions_meta(parent_session_id);
${LINK_TABLES.map(
  (table) => `CREATE TABLE ${table}${LINK_COLUMNS};
CREATE INDEX ${table}_key ON ${table}(link_key);`,
).join('\n')}
CREATE VIRTUAL TABLE sessions_fts USING fts5(session_id UNINDEXED, title, lane_label,
  opening_prompt_snippet, branch, link_labels);
PRAGMA user_version = ${SCHEMA_VERSION};`;

type LinkTable = (typeof LINK_TABLES)[number];
interface LinkRow {
  key: string;
  url?: string;
  role?: string;
  source: string;
}

/** Derived metadata index. Owns no manual edit or dismissal; `rebuild` restores it from records. */
export class SessionLinksIndex {
  private constructor(private readonly db: DatabaseSync) {}

  /**
   * Opens the index, recreating it when missing, outdated, or corrupt. `created` tells the caller
   * to rebuild from records.
   */
  static open(file: string): { index: SessionLinksIndex; created: boolean } {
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
    return { index: new SessionLinksIndex(opened.db), created: opened.created };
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

  private insertLinks(sessionId: string, table: LinkTable, rows: LinkRow[], overflow: boolean) {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO ${table} VALUES (?, ?, ?, ?, ?, ?)`);
    for (const row of rows)
      insert.run(
        sessionId,
        row.key,
        row.url ?? null,
        row.role ?? null,
        row.source,
        overflow ? 1 : 0,
      );
  }

  private write(record: SessionLinksRecord): void {
    const { sessionId, workLinks: links } = record;
    this.db.prepare('DELETE FROM sessions_meta WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM sessions_fts WHERE session_id = ?').run(sessionId);
    // Overflow auto links live only here, so a record upsert keeps them.
    for (const table of LINK_TABLES)
      this.db.prepare(`DELETE FROM ${table} WHERE session_id = ? AND overflow = 0`).run(sessionId);
    this.db
      .prepare('INSERT INTO sessions_meta VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        sessionId,
        record.executionNodeId,
        record.ownerPrincipalId,
        record.hierarchy?.parentSessionId ?? null,
        record.hierarchy?.laneLabel ?? null,
        record.title ?? null,
        record.openingPromptSnippet ?? null,
        links.project ?? null,
        links.repo ?? null,
        links.branch ?? null,
        record.updatedAt,
      );
    const rows = linkRows(links);
    for (const table of LINK_TABLES) this.insertLinks(sessionId, table, rows[table], false);
    this.db
      .prepare('INSERT INTO sessions_fts VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        sessionId,
        record.title ?? '',
        record.hierarchy?.laneLabel ?? '',
        record.openingPromptSnippet ?? '',
        links.branch ?? '',
        [...rows.session_prs, ...rows.session_tickets].map((row) => row.key).join(' '),
      );
  }

  upsert(record: SessionLinksRecord): void {
    this.transaction(() => this.write(record));
  }

  /** Auto links past the per-session cap stay searchable without growing the record. */
  addOverflow(sessionId: string, input: NativeSessionWorkLinksInput): void {
    const rows = linkRows({
      prs: (input.prs ?? []).map((pr) => ({ ...pr, source: 'auto', attachedAt: '' })),
      tickets: (input.tickets ?? []).map((ticket) => ({
        ...ticket,
        source: 'auto',
        attachedAt: '',
      })),
      runIds: input.runIds ?? [],
      dropIds: input.dropIds ?? [],
    });
    this.transaction(() => {
      for (const table of LINK_TABLES) this.insertLinks(sessionId, table, rows[table], true);
    });
  }

  /** Replace the whole index from durable records. Overflow-only auto links are not restored. */
  rebuild(records: readonly SessionLinksRecord[]): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM sessions_meta; DELETE FROM sessions_fts');
      for (const table of LINK_TABLES) this.db.exec(`DELETE FROM ${table}`);
      for (const record of records) this.write(record);
    });
  }

  sessionsLinkedTo(table: LinkTable, key: string): string[] {
    return this.db
      .prepare(`SELECT session_id FROM ${table} WHERE link_key = ? ORDER BY session_id`)
      .all(key)
      .map((row) => String(row.session_id));
  }

  linkKeys(table: LinkTable, sessionId: string): string[] {
    return this.db
      .prepare(`SELECT link_key FROM ${table} WHERE session_id = ? ORDER BY link_key`)
      .all(sessionId)
      .map((row) => String(row.link_key));
  }

  search(text: string): string[] {
    const phrase = `"${text.replaceAll('"', '""')}"`;
    return this.db
      .prepare('SELECT session_id FROM sessions_fts WHERE sessions_fts MATCH ? ORDER BY rank')
      .all(phrase)
      .map((row) => String(row.session_id));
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
