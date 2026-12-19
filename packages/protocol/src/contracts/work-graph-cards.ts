import {
  type InteractiveCardReceipt,
  MAX_CARD_JSON_CHARS,
  MAX_VISUAL_CARD_JSON_CHARS,
  MAX_VISUAL_HTML_BYTES,
  type NativeInteractiveCard,
  validateInteractiveCard,
} from '../interactive-cards.js';
import { validateVisualCardHtml } from '../visual-card-document.js';

/** Maximum number of pinned/persisted Lead custom cards stored on a single work graph. */
export const WORK_GRAPH_MAX_CARDS_PER_GRAPH = 12;

/** Maximum combined UTF-8 JSON bytes across all custom cards on a single work graph. */
export const WORK_GRAPH_MAX_TOTAL_CARD_BYTES = 512 * 1024;

/** Maximum character length for a persisted card receipt summary. */
export const WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS = 300;

/** Maximum integer range for `slotOrder`. */
export const WORK_GRAPH_CARD_MIN_SLOT_ORDER = -10_000;
export const WORK_GRAPH_CARD_MAX_SLOT_ORDER = 10_000;

/**
 * Grace window (ms) before a pending reply claim absent from the target session's commands and
 * events is treated as confirmed non-admission (e.g. client crashed or transport dropped before
 * reaching the node) and automatically unlocked back to `open`.
 */
export const WORK_GRAPH_CARD_PENDING_GRACE_MS = 15_000;

/** Allowed ADR-073 `farmslot-card` kinds for Plan Lead custom cards. */
export const WORK_GRAPH_CARD_KINDS = [
  'visual',
  'navigate',
  'choice',
  'confirm',
  'review-gate',
  'media',
  'diff',
] as const;

export type WorkGraphCardKind = (typeof WORK_GRAPH_CARD_KINDS)[number];

export type WorkGraphCardPayload = Extract<NativeInteractiveCard, { kind: WorkGraphCardKind }>;

/** Receipt lifecycle state matching Chat interactive card receipt semantics. */
export type WorkGraphCardReceiptStatus = 'open' | 'past' | 'dismissed';

export const WORK_GRAPH_CARD_RECEIPT_STATUSES: ReadonlySet<WorkGraphCardReceiptStatus> = new Set([
  'open',
  'past',
  'dismissed',
]);

const WORK_GRAPH_CARD_KIND_SET: ReadonlySet<string> = new Set(WORK_GRAPH_CARD_KINDS);
const SAFE_WORK_GRAPH_CARD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const SAFE_AUTHOR_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_PENDING_COMMAND_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const TEXT_ENCODER = new TextEncoder();

/** Gateway admission fence carried on `native.session.send` to verify a Plan card claim is live. */
export interface NativeSessionPlanCardClaim {
  graphId: string;
  cardId: string;
  expectedRevision: number;
  expectedIncarnation?: string;
}

/** Queued reply metadata held on an `open` card until native delivery submits or cancels. */
export interface WorkGraphCardPendingCommand {
  commandId: string;
  summary: string;
  sessionId?: string;
  executionNodeId?: string;
  /** Gateway-recorded principal that claimed the reply (for post-restart/grace reconciliation). */
  ownerPrincipalId?: string;
  /** Gateway-recorded ISO timestamp when the claim started (for abandoned-claim recovery). */
  queuedAt?: string;
  /** Card content revision this reply answered so later edits never close under an older answer. */
  claimedRevision?: number;
  /** When true (e.g. `visual` annotations), keep `receiptStatus: 'open'` after command submission. */
  keepOpenOnSubmit?: boolean;
}

/** Bounded Co-Pilot Lead custom card persisted on a work graph and rendered in Plan. */
export interface WorkGraphCard {
  /** Stable card ID scoped to `graphId` for in-place Lead updates. */
  id: string;
  graphId: string;
  /** Fresh token generated on each creation so remove + recreate with the same `id` never collides. */
  incarnation?: string;
  /** Monotonic content revision incremented whenever `workGraph.card.upsert` updates the card. */
  revision: number;
  /** Validated ADR-073 `farmslot-card` payload. */
  card: WorkGraphCardPayload;
  /** Relative display order (lower renders first). */
  slotOrder: number;
  /** Whether the card is pinned in the Plan Lead cards strip. */
  pinned: boolean;
  updatedAt: string;
  /** Optional native session ID of the Lead session that authored/updated this card. */
  authorSessionId?: string;
  /** Operator receipt state (`open` | `past` | `dismissed`). */
  receiptStatus: WorkGraphCardReceiptStatus;
  /** Concise receipt summary recorded when transitioning to `past`. */
  receiptSummary?: string;
  /** Present while a decision reply is claimed/queued for delivery and awaiting submission. */
  pendingCommand?: WorkGraphCardPendingCommand;
}

/** Alias matching planning domain terminology (`PlanCard` === `WorkGraphCard`). */
export type PlanCard = WorkGraphCard;

export interface WorkGraphCardUpsertInput {
  graphId: string;
  /** Stable card ID for in-place updates. */
  cardId: string;
  /** Validated ADR-073 `farmslot-card` payload. */
  card: WorkGraphCardPayload;
  slotOrder?: number;
  pinned?: boolean;
  authorSessionId?: string;
  receiptStatus?: WorkGraphCardReceiptStatus;
  receiptSummary?: string;
}

export interface WorkGraphCardRemoveInput {
  graphId: string;
  cardId: string;
}

export interface WorkGraphCardListInput {
  graphId: string;
  includeDismissed?: boolean;
  includePast?: boolean;
}

export interface WorkGraphCardTransitionInput {
  graphId: string;
  cardId: string;
  receiptStatus: WorkGraphCardReceiptStatus;
  receiptSummary?: string;
  /** Optional optimistic concurrency guard verifying the card revision the operator saw. */
  expectedRevision?: number;
  /** Optional guard verifying the card creation incarnation so remove + recreate fails closed. */
  expectedIncarnation?: string;
  /** Optional guard requiring the card to currently match this receipt status. */
  expectedStatus?: WorkGraphCardReceiptStatus;
  /** Optional guard requiring any cleared/finalized claim to still match this exact commandId. */
  expectedPendingCommandId?: string;
  /** Set a queued reply claim (`open` only) or pass `null` to clear an existing claim. */
  pendingCommand?: WorkGraphCardPendingCommand | null;
}

export interface PinnedPlanCardEntry {
  graphId: string;
  graphTitle: string;
  graphProject: string;
  card: WorkGraphCard;
}

export function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength;
}

export function isSafeWorkGraphCardId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_WORK_GRAPH_CARD_ID_RE.test(value.trim());
}

export function isSafeWorkGraphAuthorSessionId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_AUTHOR_SESSION_ID_RE.test(value.trim());
}

export function isSafeWorkGraphPendingCommandId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_PENDING_COMMAND_ID_RE.test(value.trim());
}

/** Clamp a card receipt summary cleanly within the persisted character cap without losing the full reply. */
export function clampWorkGraphCardReceiptSummary(summary: string): string {
  const normalized = summary
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS) return normalized;
  return `${normalized.slice(0, WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS - 1)}…`;
}

export function isAllowedWorkGraphCardKind(kind: string): kind is WorkGraphCardKind {
  return WORK_GRAPH_CARD_KIND_SET.has(kind);
}

export function isWorkGraphCardPayload(card: NativeInteractiveCard): card is WorkGraphCardPayload {
  return card.kind !== 'dispatch' && isAllowedWorkGraphCardKind(card.kind);
}

export function isWorkGraphCardReceiptStatus(value: unknown): value is WorkGraphCardReceiptStatus {
  return (
    typeof value === 'string' &&
    WORK_GRAPH_CARD_RECEIPT_STATUSES.has(value as WorkGraphCardReceiptStatus)
  );
}

export function workGraphCardJsonByteLength(card: WorkGraphCardPayload): number {
  return utf8ByteLength(JSON.stringify(card));
}

export type WorkGraphCardValidationResult =
  | { ok: true; card: WorkGraphCardPayload; bytes: number }
  | { ok: false; error: string };

/**
 * Strictly validate a Plan Lead custom card payload against ADR-073 schemas, byte caps,
 * allowed card kinds, safe artifact paths, and fail-closed `visual` HTML/CSS security rules.
 */
export function validateWorkGraphCardPayload(
  raw: unknown,
  cardId?: string,
): WorkGraphCardValidationResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'card must be a JSON object' };
  }
  const rawRecord = raw as Record<string, unknown>;
  const rawKind = typeof rawRecord.kind === 'string' ? rawRecord.kind.trim() : '';
  if (!isAllowedWorkGraphCardKind(rawKind)) {
    return {
      ok: false,
      error: `Unsupported plan card kind "${rawKind || 'unknown'}"; allowed: ${WORK_GRAPH_CARD_KINDS.join(', ')}`,
    };
  }

  let serializedRaw: string;
  try {
    serializedRaw = JSON.stringify(raw);
  } catch {
    return { ok: false, error: 'card payload must be JSON-serializable' };
  }
  const maxRawBytes = rawKind === 'visual' ? MAX_VISUAL_CARD_JSON_CHARS : MAX_CARD_JSON_CHARS;
  if (utf8ByteLength(serializedRaw) > maxRawBytes) {
    return {
      ok: false,
      error: `card payload exceeds ADR-073 byte limit (${maxRawBytes} bytes)`,
    };
  }

  const parsed = validateInteractiveCard(raw);
  if (!parsed || !isWorkGraphCardPayload(parsed)) {
    return {
      ok: false,
      error:
        'card payload failed ADR-073 validation (check required fields, allowlisted keys, and safe artifact paths)',
    };
  }

  if (parsed.kind === 'visual') {
    if (utf8ByteLength(parsed.html) > MAX_VISUAL_HTML_BYTES) {
      return {
        ok: false,
        error: `visual card html exceeds ADR-073 limit (${MAX_VISUAL_HTML_BYTES} bytes)`,
      };
    }
    const visualCheck = validateVisualCardHtml(parsed.html);
    if (!visualCheck.ok) {
      return { ok: false, error: visualCheck.error };
    }
  }

  const normalized: WorkGraphCardPayload = cardId ? { ...parsed, id: cardId } : parsed;
  const bytes = workGraphCardJsonByteLength(normalized);
  if (bytes > maxRawBytes) {
    return {
      ok: false,
      error: `validated card payload exceeds ADR-073 byte limit (${maxRawBytes} bytes)`,
    };
  }
  return { ok: true, card: normalized, bytes };
}

/** Map a persisted `WorkGraphCard` receipt status to the ADR-073 `InteractiveCardReceipt` shape. */
export function workGraphCardReceiptToInteractiveReceipt(
  card: Pick<WorkGraphCard, 'receiptStatus' | 'receiptSummary' | 'pendingCommand'>,
): InteractiveCardReceipt | undefined {
  if (card.receiptStatus === 'dismissed') {
    return { phase: 'dismissed' };
  }
  if (card.receiptStatus === 'past') {
    return {
      phase: 'submitted',
      summary: card.receiptSummary?.trim() || 'Completed',
    };
  }
  if (card.pendingCommand) {
    return {
      phase: 'queued',
      commandId: card.pendingCommand.commandId,
      summary: card.pendingCommand.summary,
    };
  }
  return undefined;
}

/** Deterministic sort: pinned first, then `slotOrder` ascending, newest `updatedAt`, then `id`. */
export function sortWorkGraphCards(cards: readonly WorkGraphCard[]): WorkGraphCard[] {
  return [...cards].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.slotOrder !== b.slotOrder) return a.slotOrder - b.slotOrder;
    const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Collect pinned Lead custom cards across scoped non-archived work graphs.
 * When `focusedGraphId` is present and matches a scoped graph, only that graph's cards are shown
 * first (or all scoped graphs' pinned cards with focused graph ordered first).
 */
export function collectPinnedPlanCards(
  graphs: readonly {
    graph: { id: string; title: string; project: string; status: string };
    cards?: readonly WorkGraphCard[];
  }[],
  focusedGraphId?: string,
): PinnedPlanCardEntry[] {
  const focus = focusedGraphId?.trim() || '';
  const liveGraphs = graphs.filter(
    (entry) =>
      entry.graph.status !== 'archived' && Array.isArray(entry.cards) && entry.cards.length > 0,
  );
  const orderedGraphs = focus
    ? [...liveGraphs].sort((a, b) => {
        if (a.graph.id === focus && b.graph.id !== focus) return -1;
        if (b.graph.id === focus && a.graph.id !== focus) return 1;
        return 0;
      })
    : liveGraphs;

  const entries: PinnedPlanCardEntry[] = [];
  for (const entry of orderedGraphs) {
    const pinnedCards = sortWorkGraphCards(entry.cards ?? []).filter((card) => card.pinned);
    for (const card of pinnedCards) {
      entries.push({
        graphId: entry.graph.id,
        graphTitle: entry.graph.title,
        graphProject: entry.graph.project,
        card,
      });
    }
  }
  return entries;
}

export * from './work-graph-card-reply.js';
