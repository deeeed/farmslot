import releaseNotesJson from '../generated/release-notes.json';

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
}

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
export const MAX_SEEN_OTA_ITEM_IDS = 100;

const parsedNotes = releaseNotesJson as ReleaseNotesPayload;

export const COMPANION_RELEASE_NOTES: ReleaseNotesPayload = {
  version: parsedNotes.version ?? '0.0.0',
  date: parsedNotes.date ?? null,
  items: Array.isArray(parsedNotes.items)
    ? parsedNotes.items.filter((item) => typeof item === 'string' && item.length > 0)
    : [],
};

export function compareSemver(a: string, b: string): number {
  const parse = (value: string) =>
    value
      .split('.')
      .map((part) => Number.parseInt(part, 10))
      .map((part) => (Number.isFinite(part) ? part : 0));
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

export function isVersionNewer(candidate: string, baseline: string | null | undefined): boolean {
  if (!baseline) return true;
  return compareSemver(candidate, baseline) > 0;
}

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

export function parseSeenOtaItemIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return mergeSeenOtaItemIds(
      [],
      parsed.filter((entry): entry is string => typeof entry === 'string'),
    );
  } catch {
    return [];
  }
}

export function mergeSeenOtaItemIds(
  existing: readonly string[],
  added: readonly string[],
  maxItems = MAX_SEEN_OTA_ITEM_IDS,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const rawId of [...existing, ...added]) {
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id) continue;
    if (seen.has(id)) {
      const existingIndex = ordered.indexOf(id);
      if (existingIndex >= 0) ordered.splice(existingIndex, 1);
    } else {
      seen.add(id);
    }
    ordered.push(id);
  }
  return ordered.length > maxItems ? ordered.slice(ordered.length - maxItems) : ordered;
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

export function evaluateWhatsNewPrompt(
  persisted: WhatsNewPersistedState,
  runtime: WhatsNewRuntimeContext,
): WhatsNewEvaluationResult {
  const nativeNotes = runtime.nativeReleaseNotes ?? COMPANION_RELEASE_NOTES;
  const targetVersion = nativeNotes.version || runtime.appVersion;
  const currentUpdateId = normalizeOptionalString(runtime.currentUpdateId);
  const otaNotes = normalizeOtaReleaseNotes(runtime.otaReleaseNotes);
  const seenOtaIds = new Set(persisted.seenOtaItemIds);
  const unseenOtaItems = otaNotes.filter((item) => !seenOtaIds.has(item.id));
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
          seenOtaItemIds: mergeSeenOtaItemIds(persisted.seenOtaItemIds, shownOtaIds),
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
        seenOtaItemIds: persisted.seenOtaItemIds,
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
          seenOtaItemIds: mergeSeenOtaItemIds(persisted.seenOtaItemIds, shownOtaIds),
        },
      };
    }

    return {
      action: 'silent-update',
      nextState: {
        seenVersion: persisted.seenVersion ?? targetVersion,
        seenUpdateId: currentUpdateId,
        seenOtaItemIds: persisted.seenOtaItemIds,
      },
    };
  }

  return { action: 'none' };
}

export function buildManualWhatsNewPayload(
  runtime: WhatsNewRuntimeContext,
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

  if (otaNotes.length > 0 && nativeNotes.items.length > 0) {
    const otaTexts = otaNotes.map((item) => item.text);
    return {
      kind: 'combined',
      kicker: isOtaLaunch ? "What's new · OTA update" : "What's new",
      version: targetVersion,
      date: displayDate,
      updateId: isOtaLaunch ? currentUpdateId : null,
      items: [...otaTexts, ...nativeNotes.items],
      sections: [
        { title: 'OTA Updates', items: otaTexts },
        { title: `Companion v${targetVersion}`, items: nativeNotes.items },
      ],
      otaItemIds: otaNotes.map((item) => item.id),
    };
  }

  if (otaNotes.length > 0) {
    return {
      kind: 'ota',
      kicker: "What's new · OTA update",
      version: targetVersion,
      date: displayDate,
      updateId: isOtaLaunch ? currentUpdateId : null,
      items: otaNotes.map((item) => item.text),
      otaItemIds: otaNotes.map((item) => item.id),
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
