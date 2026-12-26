import { compareSemver, isVersionNewer } from '@farmslot/protocol/format';

import releaseNotesJson from '../generated/release-notes.json';

export { compareSemver, isVersionNewer };

export interface OtaReleaseNoteItem {
  id: string;
  text: string;
}

export interface ReleaseNotesPayload {
  version: string;
  date: string | null;
  items: string[];
}

export type WhatsNewKind = 'native' | 'ota' | 'combined';

export interface WhatsNewSection {
  title: string;
  items: string[];
}

export interface WhatsNewDisplayPayload {
  kind: WhatsNewKind;
  kicker: string;
  version: string;
  date: string | null;
  updateId: string | null;
  items: string[];
  sections?: WhatsNewSection[];
  otaItemIds: string[];
}

export interface WhatsNewPersistedState {
  seenVersion: string | null;
  seenUpdateId: string | null;
  seenOtaItemIds: string[];
  /** Items the last OTA with new notes added; the manual What's New lists them first. */
  lastOtaItemIds: string[];
}

/** The recorded delta and the update it was recorded for. */
export type LastOtaDelta = Pick<WhatsNewPersistedState, 'seenUpdateId' | 'lastOtaItemIds'>;

export interface WhatsNewRuntimeContext {
  appVersion: string;
  isEmbeddedLaunch: boolean;
  currentUpdateId: string | null;
  createdAt?: Date | string | number | null;
  otaReleaseNotes: OtaReleaseNoteItem[];
  nativeReleaseNotes?: ReleaseNotesPayload;
}

export type WhatsNewEvaluationResult =
  | {
      action: 'show';
      payload: WhatsNewDisplayPayload;
      onDismissState: WhatsNewPersistedState;
    }
  | {
      action: 'silent-update';
      nextState: WhatsNewPersistedState;
    }
  | {
      action: 'none';
    };

export const WHATS_NEW_SEEN_VERSION_KEY = '@farmslot:whats-new-seen-version';
export const WHATS_NEW_SEEN_UPDATE_ID_KEY = '@farmslot:whats-new-seen-update-id';
export const WHATS_NEW_SEEN_OTA_ITEM_IDS_KEY = '@farmslot:whats-new-seen-ota-item-ids';
export const WHATS_NEW_LAST_OTA_ITEM_IDS_KEY = '@farmslot:whats-new-last-ota-item-ids';

const parsedNotes = releaseNotesJson as ReleaseNotesPayload;

export const COMPANION_RELEASE_NOTES: ReleaseNotesPayload = {
  version: parsedNotes.version ?? '0.0.0',
  date: parsedNotes.date ?? null,
  items: Array.isArray(parsedNotes.items)
    ? parsedNotes.items.filter((item) => typeof item === 'string' && item.length > 0)
    : [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeOtaReleaseNotes(raw: unknown): OtaReleaseNoteItem[] {
  if (!Array.isArray(raw)) return [];
  const items: OtaReleaseNoteItem[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!id || !text || seenIds.has(id)) continue;
    seenIds.add(id);
    items.push({ id, text });
  }
  return items;
}

export function extractOtaReleaseNotes(
  manifest: unknown,
  fallbackExtra?: unknown,
): OtaReleaseNoteItem[] {
  let manifestNotes: unknown;
  if (isRecord(manifest) && isRecord(manifest.extra)) {
    const expoClient = manifest.extra.expoClient;
    if (isRecord(expoClient) && isRecord(expoClient.extra)) {
      manifestNotes = expoClient.extra.otaReleaseNotes;
    }
  }
  if (Array.isArray(manifestNotes)) {
    return normalizeOtaReleaseNotes(manifestNotes);
  }
  if (isRecord(fallbackExtra) && Array.isArray(fallbackExtra.otaReleaseNotes)) {
    return normalizeOtaReleaseNotes(fallbackExtra.otaReleaseNotes);
  }
  return [];
}

export function parseStoredOtaItemIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ids = parsed
      .filter((entry): entry is string => typeof entry === 'string')
      .map((id) => id.trim())
      .filter(Boolean);
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

export function formatIsoDate(value: Date | string | number | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
  }
  return null;
}

export function formatShortUpdateId(updateId: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(updateId);
  return normalized ? normalized.slice(0, 8) : null;
}

/** Earlier app versions kept only this many seen IDs and forgot the rest. */
const LEGACY_SEEN_OTA_ITEM_LIMIT = 100;

/**
 * Seen IDs, repaired when an earlier app version truncated them. Notes are listed newest first,
 * so whatever follows the first seen note was in an earlier OTA too.
 */
function restoreSeenOtaItemIds(
  persisted: WhatsNewPersistedState,
  otaNotes: readonly OtaReleaseNoteItem[],
): string[] {
  const { seenOtaItemIds, lastOtaItemIds } = persisted;
  if (lastOtaItemIds.length > 0 || seenOtaItemIds.length !== LEGACY_SEEN_OTA_ITEM_LIMIT) {
    return seenOtaItemIds;
  }
  const seen = new Set(seenOtaItemIds);
  const firstSeen = otaNotes.findIndex((item) => seen.has(item.id));
  if (firstSeen < 0) return seenOtaItemIds;
  return [...new Set([...seenOtaItemIds, ...otaNotes.slice(firstSeen).map((item) => item.id)])];
}

export function evaluateWhatsNewPrompt(
  persisted: WhatsNewPersistedState,
  runtime: WhatsNewRuntimeContext,
): WhatsNewEvaluationResult {
  const nativeNotes = runtime.nativeReleaseNotes ?? COMPANION_RELEASE_NOTES;
  const targetVersion = nativeNotes.version || runtime.appVersion;
  const currentUpdateId = normalizeOptionalString(runtime.currentUpdateId);
  const otaNotes = normalizeOtaReleaseNotes(runtime.otaReleaseNotes);
  const seenOtaItemIds = restoreSeenOtaItemIds(persisted, otaNotes);
  const seenOtaIds = new Set(seenOtaItemIds);
  const unseenOtaItems = otaNotes.filter((item) => !seenOtaIds.has(item.id));
  // Everything in this bundle is seen once the prompt is dismissed. IDs the bundle no longer
  // carries are dropped, which bounds the list without evicting notes that still ship.
  const bundledOtaIds = otaNotes.map((item) => item.id);
  const otaDate = formatIsoDate(runtime.createdAt) ?? nativeNotes.date;

  const isNativeVersionBump =
    nativeNotes.items.length > 0 && isVersionNewer(targetVersion, persisted.seenVersion);
  const isNewOtaLaunch =
    !runtime.isEmbeddedLaunch &&
    currentUpdateId !== null &&
    currentUpdateId !== normalizeOptionalString(persisted.seenUpdateId);

  if (isNativeVersionBump) {
    if (isNewOtaLaunch && unseenOtaItems.length > 0) {
      const shownOtaIds = unseenOtaItems.map((item) => item.id);
      const otaTexts = unseenOtaItems.map((item) => item.text);
      return {
        action: 'show',
        payload: {
          kind: 'combined',
          kicker: "What's new · OTA update",
          version: targetVersion,
          date: otaDate,
          updateId: currentUpdateId,
          items: [...otaTexts, ...nativeNotes.items],
          sections: [
            { title: 'OTA Updates', items: otaTexts },
            { title: `Companion v${targetVersion}`, items: nativeNotes.items },
          ],
          otaItemIds: shownOtaIds,
        },
        onDismissState: {
          seenVersion: targetVersion,
          seenUpdateId: currentUpdateId,
          seenOtaItemIds: bundledOtaIds,
          lastOtaItemIds: shownOtaIds,
        },
      };
    }

    return {
      action: 'show',
      payload: {
        kind: 'native',
        kicker: "What's new",
        version: targetVersion,
        date: nativeNotes.date,
        updateId: null,
        items: nativeNotes.items,
        otaItemIds: [],
      },
      onDismissState: {
        seenVersion: targetVersion,
        seenUpdateId: isNewOtaLaunch ? currentUpdateId : persisted.seenUpdateId,
        seenOtaItemIds,
        lastOtaItemIds: persisted.lastOtaItemIds,
      },
    };
  }

  if (isNewOtaLaunch) {
    if (unseenOtaItems.length > 0) {
      const shownOtaIds = unseenOtaItems.map((item) => item.id);
      return {
        action: 'show',
        payload: {
          kind: 'ota',
          kicker: "What's new · OTA update",
          version: targetVersion,
          date: otaDate,
          updateId: currentUpdateId,
          items: unseenOtaItems.map((item) => item.text),
          otaItemIds: shownOtaIds,
        },
        onDismissState: {
          seenVersion: targetVersion,
          seenUpdateId: currentUpdateId,
          seenOtaItemIds: bundledOtaIds,
          lastOtaItemIds: shownOtaIds,
        },
      };
    }

    return {
      action: 'silent-update',
      nextState: {
        seenVersion: persisted.seenVersion ?? targetVersion,
        seenUpdateId: currentUpdateId,
        seenOtaItemIds,
        lastOtaItemIds: persisted.lastOtaItemIds,
      },
    };
  }

  return { action: 'none' };
}

export function buildManualWhatsNewPayload(
  runtime: WhatsNewRuntimeContext,
  lastOta: LastOtaDelta,
): WhatsNewDisplayPayload | null {
  const nativeNotes = runtime.nativeReleaseNotes ?? COMPANION_RELEASE_NOTES;
  const targetVersion = nativeNotes.version || runtime.appVersion;
  const currentUpdateId = normalizeOptionalString(runtime.currentUpdateId);
  const otaNotes = normalizeOtaReleaseNotes(runtime.otaReleaseNotes);
  const isOtaLaunch = !runtime.isEmbeddedLaunch && currentUpdateId !== null;
  const displayDate = isOtaLaunch
    ? (formatIsoDate(runtime.createdAt) ?? nativeNotes.date)
    : nativeNotes.date;

  if (otaNotes.length === 0 && nativeNotes.items.length === 0) {
    return null;
  }

  if (otaNotes.length > 0) {
    // A delta recorded for another update would label older notes as the latest.
    const isRecordedUpdate = isOtaLaunch && lastOta.seenUpdateId === currentUpdateId;
    const lastOtaIds = new Set(isRecordedUpdate ? lastOta.lastOtaItemIds : []);
    const latest = otaNotes.filter((item) => lastOtaIds.has(item.id));
    const earlier = otaNotes.filter((item) => !lastOtaIds.has(item.id));
    const ordered = [...latest, ...earlier];
    const hasNativeNotes = nativeNotes.items.length > 0;
    const sections: WhatsNewSection[] = [
      { title: 'Latest OTA update', items: latest.map((item) => item.text) },
      {
        title: latest.length > 0 ? 'Earlier OTA updates' : 'OTA Updates',
        items: earlier.map((item) => item.text),
      },
      { title: `Companion v${targetVersion}`, items: nativeNotes.items },
    ].filter((section) => section.items.length > 0);
    return {
      kind: hasNativeNotes ? 'combined' : 'ota',
      kicker: isOtaLaunch || !hasNativeNotes ? "What's new · OTA update" : "What's new",
      version: targetVersion,
      date: displayDate,
      updateId: isOtaLaunch ? currentUpdateId : null,
      items: [...ordered.map((item) => item.text), ...nativeNotes.items],
      sections,
      otaItemIds: ordered.map((item) => item.id),
    };
  }

  return {
    kind: 'native',
    kicker: "What's new",
    version: targetVersion,
    date: nativeNotes.date,
    updateId: null,
    items: nativeNotes.items,
    otaItemIds: [],
  };
}
