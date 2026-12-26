// Opening a dormant session whose summary has no current window, without reading its whole journal.
import { statSync } from 'node:fs';

import { extractOpeningPromptFromEvents, type NativeSessionEvent } from '@farmslot/protocol';

import { forEachJournalLineReverseSync } from '../journal-tail.js';
import { forEachJournalLine } from '../storage.js';

import { attachSessionLiveUsage } from './conversation-view.js';
import { eventPage, journalWindow, RETAINED_EVENT_BYTES, RETAINED_EVENTS } from './event-window.js';
import {
  commitSessionsRevision,
  scanSettledJournalSummary,
  SettledJournalScan,
} from './journal.js';
import {
  dormantWindows,
  provisionalWindows,
  type SavedWindow,
  savedWindow,
  TurnIndex,
} from './turn-window.js';
import {
  type JournalEntry,
  type ManagerState,
  NativeCommandReceipts,
  type SessionRecord,
} from './types.js';

/** A journal this small is read in full at once: tens of milliseconds, and exact from the start. */
export const EAGER_SCAN_BYTES = 8 * 1024 * 1024;

/** Each manager's background scans, one after another so opening several reads one at a time. */
const upgrades = new WeakMap<ManagerState, Promise<void>>();
const upgrading = new WeakSet<SessionRecord>();
/** Sessions whose background scan failed: only an exact read opens them. */
const unscanned = new WeakSet<SessionRecord>();

/** Resolves once the scans started so far are over. For tests. */
export function windowUpgrades(state: ManagerState): Promise<void> {
  return upgrades.get(state) ?? Promise.resolve();
}

/** The journal's first events, up to a page: where a session's opening prompt is. */
function headEvents(file: string, length: number): NativeSessionEvent[] {
  return eventPage({ events: [], eventWindow: journalWindow(file, length) }, 0, length, 200);
}

/** A window from the journal's last entries; undefined when they hold no event. */
function tailWindow(record: SessionRecord, file: string): SavedWindow | undefined {
  const entries: JournalEntry[] = [];
  let bytes = 0;
  let events = 0;
  forEachJournalLineReverseSync(file, (line, { trailingFragment }) => {
    // A write still in progress is no entry yet.
    if (trailingFragment) return true;
    const { commands, event } = JSON.parse(line) as JournalEntry;
    entries.push({ commands, event });
    if (event) events++;
    bytes += Buffer.byteLength(line);
    return events < RETAINED_EVENTS && bytes < RETAINED_EVENT_BYTES;
  });
  const length = entries.find(({ event }) => event)?.event?.sequence;
  if (!length) return undefined;
  const commands = new NativeCommandReceipts();
  for (const entry of entries.reverse())
    for (const command of entry.commands ?? []) commands.set(command.commandId, command);
  const window = savedWindow({ info: record.info, commands, events: [] }, new TurnIndex());
  const head = headEvents(file, length);
  const openingPrompt = extractOpeningPromptFromEvents(head);
  return { ...window, length, first: head[0], openingPrompt, tailOnly: true };
}

/** Install the window of the journal's full scan, and correct what was shown before it. */
function installWindow(state: ManagerState, record: SessionRecord, scanned: SessionRecord): void {
  const window =
    scanned.info.ownerPrincipalId === record.info.ownerPrincipalId && dormantWindows.get(scanned);
  if (!window) throw new Error('Native journal changed since its summary');
  const shown = provisionalWindows.get(record);
  provisionalWindows.delete(record);
  dormantWindows.set(record, window);
  // An older summary can hold the usage of the session's last generation only.
  const info = attachSessionLiveUsage(record.info, window.analytics);
  if (JSON.stringify(info.liveUsage) !== JSON.stringify(record.info.liveUsage)) {
    record.info = info;
    commitSessionsRevision(state);
  }
  const facts = ({ analytics, openingPrompt, commands, queuedCount }: SavedWindow) =>
    JSON.stringify([analytics, openingPrompt, commands.slice(-100), queuedCount]);
  const conversation = record.conversations.get('');
  if (!shown || !conversation || facts(shown) === facts(window)) return;
  record.conversations.delete('');
  conversation.expire();
}

async function scanInBackground(state: ManagerState, record: SessionRecord, file: string) {
  // Replayed, resumed, archived or read exactly meanwhile: this scan has nothing left to add.
  const wanted = () => state.dormant.get(record) === file && !dormantWindows.has(record);
  if (!wanted()) return;
  const { size } = statSync(file);
  const scan = new SettledJournalScan(state, file);
  const visiting = (visit: (line: string) => void) => (line: string) => {
    if (!wanted()) return false;
    visit(line);
    return true;
  };
  await forEachJournalLine(
    file,
    visiting((line) => scan.visit(line)),
  );
  if (!wanted()) return;
  const settled = scan.settled();
  const reindex = settled ? scan.reindex() : undefined;
  if (reindex) await forEachJournalLine(file, visiting(reindex));
  if (!wanted()) return;
  if (!settled || statSync(file).size !== size)
    throw new Error('Native journal changed since its summary');
  installWindow(state, record, scan.save());
}

function scheduleUpgrade(state: ManagerState, record: SessionRecord, file: string): void {
  if (upgrading.has(record)) return;
  upgrading.add(record);
  const upgrade = windowUpgrades(state)
    .then(() => scanInBackground(state, record, file))
    .catch(() => {
      // The next read scans the journal itself and reports the failure to its caller.
      unscanned.add(record);
      provisionalWindows.delete(record);
    })
    .finally(() => upgrading.delete(record));
  upgrades.set(state, upgrade);
}

/**
 * The window a dormant session is read through. Without a current one, a large journal is opened
 * from its tail at once and read in full in the background; viewers then open it again if what they
 * were shown was not exact. `turns` asks for turn starts, which only a saved window or the full
 * scan has. Pre-window summaries are upgraded only when opened, never during inventory reads.
 */
export function ensureWindow(
  state: ManagerState,
  record: SessionRecord,
  file: string,
  { turns = false }: { turns?: boolean } = {},
): SavedWindow {
  const current = dormantWindows.get(record);
  if (current) return current;
  if (statSync(file).size > EAGER_SCAN_BYTES && !unscanned.has(record)) {
    let window = provisionalWindows.get(record);
    if (!window) window = tailWindow(record, file);
    else if (!window.openingPrompt && !window.tailOnly)
      window = {
        ...window,
        openingPrompt: extractOpeningPromptFromEvents(headEvents(file, window.length)),
      };
    if (window && !(turns && window.tailOnly)) {
      provisionalWindows.set(record, window);
      scheduleUpgrade(state, record, file);
      return window;
    }
  }
  const scan = scanSettledJournalSummary(state, file);
  if (scan.status !== 'settled') throw new Error('Native journal changed since its summary');
  installWindow(state, record, scan.record);
  return dormantWindows.get(record)!;
}
