import {
  createCustomQuickAskId,
  QUICK_ASK_MAX_CUSTOM_PRESETS,
  type QuickAskBuiltInEdit,
  type QuickAskConfig,
  type QuickAskPreset,
  sanitizeQuickAskConfig,
} from './quick-asks.js';

/**
 * Ordered personal lists the gateway keeps per exact identity: sidebar pins and Quick Asks. Clients
 * send changes, never whole lists, so two devices editing at once keep each other's entries.
 */
export interface OperatorListChange<E> {
  /** Entries to add, or to replace where the same key is already saved. */
  entries?: E[];
  remove?: string[];
  /** Keys in their new order; they trade places among themselves and other entries stay put. */
  order?: string[];
  /** Only add `entries` whose key is not saved yet, so an old device copy never replaces one. */
  onlyIfUnset?: boolean;
}

/** The caller's own list, named by the exact identity generation it belongs to. */
export interface OperatorListRecord<E> {
  principalId: string;
  principalGeneration: number;
  entries: E[];
}

export interface OperatorListSpec<E> {
  key(entry: E): string;
  /** The entry in its one canonical form, or undefined when it is not valid. */
  parse(value: unknown): E | undefined;
  /** The order clients keep entries in, beyond the one the person chose. */
  arrange(entries: E[]): E[];
  /** Whether a list this long may be saved. */
  fits(entries: readonly E[]): boolean;
  /** The entries of a device's own older list to add to the list already saved. */
  handOver(own: readonly E[], saved: readonly E[]): E[];
}

// ─── Pins ───

interface OperatorPinFields {
  createdAt: string;
  label?: string;
}

export type OperatorPin =
  | (OperatorPinFields & { kind: 'slot'; slotId: string })
  | (OperatorPinFields & { kind: 'run'; runId: string })
  | (OperatorPinFields & { kind: 'native'; nativeSessionId: string; executionNodeId: string })
  /** Where the Co-Pilot shortcut sits; without this entry it is pinned first. */
  | (OperatorPinFields & { kind: 'copilot'; pinned: boolean });

export type OperatorPinsRecord = OperatorListRecord<OperatorPin>;
export type OperatorPinsSetParams = OperatorListChange<OperatorPin>;

export const OPERATOR_PINS_MAX = 500;
const PIN_ID_MAX = 256;
const PIN_LABEL_MAX = 200;

export function operatorPinKey(pin: OperatorPin): string {
  switch (pin.kind) {
    case 'slot':
      return `slot:${pin.slotId}`;
    case 'run':
      return `run:${pin.runId}`;
    case 'native':
      return `native:${pin.executionNodeId}:${pin.nativeSessionId}`;
    case 'copilot':
      return 'copilot';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePin(value: unknown): OperatorPin | undefined {
  if (!isRecord(value)) return undefined;
  const id = (field: string): string => {
    const raw = value[field];
    const text = typeof raw === 'string' ? raw.trim() : '';
    return text.length <= PIN_ID_MAX ? text : '';
  };
  const at = typeof value.createdAt === 'string' ? Date.parse(value.createdAt) : Number.NaN;
  if (Number.isNaN(at)) return undefined;
  if (value.label !== undefined && typeof value.label !== 'string') return undefined;
  const label = value.label?.trim().slice(0, PIN_LABEL_MAX).trim();
  const fields = { createdAt: new Date(at).toISOString(), ...(label ? { label } : {}) };
  switch (value.kind) {
    case 'slot': {
      const slotId = id('slotId');
      return slotId ? { kind: 'slot', slotId, ...fields } : undefined;
    }
    case 'run': {
      const runId = id('runId');
      return runId ? { kind: 'run', runId, ...fields } : undefined;
    }
    case 'native': {
      const nativeSessionId = id('nativeSessionId');
      const executionNodeId = id('executionNodeId');
      return nativeSessionId && executionNodeId
        ? { kind: 'native', nativeSessionId, executionNodeId, ...fields }
        : undefined;
    }
    case 'copilot':
      return typeof value.pinned === 'boolean'
        ? { kind: 'copilot', pinned: value.pinned, createdAt: fields.createdAt }
        : undefined;
    default:
      return undefined;
  }
}

export const OPERATOR_PINS: OperatorListSpec<OperatorPin> = {
  key: operatorPinKey,
  parse: parsePin,
  arrange: (pins) => pins,
  fits: (pins) => pins.length <= OPERATOR_PINS_MAX,
  handOver(own, saved) {
    const added = unsaved(this, own, saved);
    // Appending "pinned", the default, would move Co-Pilot from first to last on every device.
    return saved.length === 0
      ? added
      : added.filter((pin) => !(pin.kind === 'copilot' && pin.pinned));
  },
};

// ─── Quick Asks ───

/** One difference from the built-in Quick Asks. */
export type OperatorQuickAsk =
  | { kind: 'hidden'; id: string }
  | ({ kind: 'edited'; id: string } & QuickAskBuiltInEdit)
  | ({ kind: 'custom' } & Omit<QuickAskPreset, 'builtIn'>);

export type OperatorQuickAsksRecord = OperatorListRecord<OperatorQuickAsk>;
export type OperatorQuickAsksSetParams = OperatorListChange<OperatorQuickAsk>;

export function quickAskEntries(config: QuickAskConfig): OperatorQuickAsk[] {
  const safe = sanitizeQuickAskConfig(config);
  return [
    ...safe.hiddenBuiltInIds.map((id) => ({ kind: 'hidden' as const, id })),
    ...Object.entries(safe.editedBuiltIns).map(([id, edit]) => ({
      kind: 'edited' as const,
      id,
      ...edit,
    })),
    ...safe.customPresets.map(({ id, label, prompt, contexts }) => ({
      kind: 'custom' as const,
      id,
      label,
      prompt,
      contexts,
    })),
  ];
}

export function quickAskConfigFromEntries(entries: readonly OperatorQuickAsk[]): QuickAskConfig {
  return sanitizeQuickAskConfig({
    hiddenBuiltInIds: entries.flatMap((entry) => (entry.kind === 'hidden' ? [entry.id] : [])),
    editedBuiltIns: Object.fromEntries(
      entries.flatMap((entry) => (entry.kind === 'edited' ? [[entry.id, entry]] : [])),
    ),
    customPresets: entries.filter((entry) => entry.kind === 'custom'),
  });
}

function parseQuickAsk(value: unknown): OperatorQuickAsk | undefined {
  if (!isRecord(value) || typeof value.id !== 'string') return undefined;
  const config = sanitizeQuickAskConfig({
    hiddenBuiltInIds: value.kind === 'hidden' ? [value.id] : [],
    editedBuiltIns: value.kind === 'edited' ? { [value.id]: value } : {},
    customPresets: value.kind === 'custom' ? [value] : [],
  });
  return quickAskEntries(config)[0];
}

const QUICK_ASK_KINDS: readonly OperatorQuickAsk['kind'][] = ['hidden', 'edited', 'custom'];

export const OPERATOR_QUICK_ASKS: OperatorListSpec<OperatorQuickAsk> = {
  key: (entry) => `${entry.kind}:${entry.id}`,
  parse: parseQuickAsk,
  // `QuickAskConfig` holds each kind separately, so only the order within a kind survives there.
  arrange: (entries) =>
    QUICK_ASK_KINDS.flatMap((kind) => entries.filter((entry) => entry.kind === kind)),
  fits: (entries) =>
    entries.filter((entry) => entry.kind === 'custom').length <= QUICK_ASK_MAX_CUSTOM_PRESETS,
  handOver(own, saved) {
    const added = unsaved(this, own, saved);
    // Two devices can derive one id from the same label for different prompts; keep both texts.
    const text = (entry: OperatorQuickAsk) => JSON.stringify({ ...entry, id: '' });
    const savedTexts = new Set(saved.map(text));
    const ids = new Set([...saved, ...own].map((entry) => entry.id));
    for (const entry of own) {
      if (entry.kind !== 'custom' || added.includes(entry) || savedTexts.has(text(entry))) continue;
      const id = createCustomQuickAskId(entry.label, ids);
      ids.add(id);
      added.push({ ...entry, id });
    }
    return added;
  },
};

// ─── Changes ───

/** Entries are canonical, so equal entries serialize equally. */
function sameEntry(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function unsaved<E>(spec: OperatorListSpec<E>, own: readonly E[], saved: readonly E[]): E[] {
  const keys = new Set(saved.map((entry) => spec.key(entry)));
  return own.filter((entry) => !keys.has(spec.key(entry)));
}

export function applyOperatorListChange<E>(
  spec: OperatorListSpec<E>,
  saved: readonly E[],
  change: OperatorListChange<E>,
): E[] {
  const next = new Map(saved.map((entry) => [spec.key(entry), entry]));
  for (const key of change.remove ?? []) next.delete(key);
  for (const entry of change.entries ?? []) {
    const key = spec.key(entry);
    if (!(change.onlyIfUnset && next.has(key))) next.set(key, entry);
  }
  const moving = new Set((change.order ?? []).filter((key) => next.has(key)));
  const moved = [...moving];
  let at = 0;
  const ordered = [...next.keys()].map((key) => (moving.has(key) ? moved[at++]! : key));
  return spec.arrange(ordered.map((key) => next.get(key)!));
}

/** The change that turns `from` into `to`, or undefined when they are equal. */
export function operatorListChange<E>(
  spec: OperatorListSpec<E>,
  from: readonly E[],
  to: readonly E[],
): OperatorListChange<E> | undefined {
  const before = new Map(from.map((entry) => [spec.key(entry), entry]));
  const keys = to.map((entry) => spec.key(entry));
  const kept = new Set(keys);
  const entries = to.filter((entry) => !sameEntry(before.get(spec.key(entry)), entry));
  const remove = [...before.keys()].filter((key) => !kept.has(key));
  const change = {
    ...(entries.length > 0 ? { entries } : {}),
    ...(remove.length > 0 ? { remove } : {}),
  };
  const unordered = applyOperatorListChange(spec, from, change);
  if (unordered.some((entry, index) => spec.key(entry) !== keys[index]))
    return { ...change, order: keys };
  return entries.length + remove.length > 0 ? change : undefined;
}

/** A gateway reply or event. Entries a newer gateway adds are ignored. */
export function parseOperatorListRecord<E>(
  spec: OperatorListSpec<E>,
  value: unknown,
): OperatorListRecord<E> | undefined {
  if (
    !isRecord(value) ||
    typeof value.principalId !== 'string' ||
    typeof value.principalGeneration !== 'number' ||
    !Array.isArray(value.entries)
  )
    return undefined;
  return {
    principalId: value.principalId,
    principalGeneration: value.principalGeneration,
    entries: parseOperatorListEntries(spec, value.entries),
  };
}

/** Lenient read: invalid and repeated entries are dropped. */
export function parseOperatorListEntries<E>(
  spec: OperatorListSpec<E>,
  values: readonly unknown[],
): E[] {
  const seen = new Map<string, E>();
  for (const value of values) {
    const entry = spec.parse(value);
    if (entry !== undefined && !seen.has(spec.key(entry))) seen.set(spec.key(entry), entry);
  }
  return spec.arrange([...seen.values()]);
}
