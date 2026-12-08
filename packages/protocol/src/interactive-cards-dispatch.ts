import type { WorkerTransport } from './contracts/agents.js';
import type {
  InteractiveCardEnvelope,
  InteractiveDispatchCard,
  InteractiveDispatchSelection,
} from './interactive-cards.js';

const MAX_FIELD_CHARS = 160;
const MAX_TASK_CHARS = 500;

const VALID_DISPATCH_TRANSPORTS = new Set<WorkerTransport>(['native', 'tmux']);

const DISPATCH_CARD_KEYS: ReadonlySet<string> = new Set([
  'version',
  'kind',
  'id',
  'title',
  'detail',
  'submitLabel',
  'links',
  'project',
  'task',
  'flow',
  'machine',
  'slot',
  'runner',
  'model',
  'effort',
  'transport',
  'executionTemplateId',
  'qaProfileId',
  'allowDirectDispatch',
]);

function hasOnlyDispatchKeys(record: Readonly<Record<string, unknown>>): boolean {
  for (const key of Object.keys(record)) {
    if (!DISPATCH_CARD_KEYS.has(key)) return false;
  }
  return true;
}

function readOptionalDispatchString(
  record: Readonly<Record<string, unknown>>,
  key: string,
  maxLength: number,
): { ok: true; value: string | undefined } | { ok: false } {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = record[key];
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length > maxLength) return { ok: false };
  return { ok: true, value: trimmed || undefined };
}

function readOptionalDispatchBoolean(
  record: Readonly<Record<string, unknown>>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false } {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = record[key];
  if (typeof raw !== 'boolean') return { ok: false };
  return { ok: true, value: raw };
}

function readOptionalDispatchTransport(
  record: Readonly<Record<string, unknown>>,
): { ok: true; value: WorkerTransport | undefined } | { ok: false } {
  if (!Object.hasOwn(record, 'transport') || record.transport === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = record.transport;
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (!VALID_DISPATCH_TRANSPORTS.has(trimmed as WorkerTransport)) return { ok: false };
  return { ok: true, value: trimmed as WorkerTransport };
}

type DispatchStringField =
  | 'project'
  | 'task'
  | 'flow'
  | 'machine'
  | 'slot'
  | 'runner'
  | 'model'
  | 'effort'
  | 'executionTemplateId'
  | 'qaProfileId';

const DISPATCH_STRING_FIELDS: ReadonlyArray<readonly [DispatchStringField, number]> = [
  ['project', MAX_FIELD_CHARS],
  ['task', MAX_TASK_CHARS],
  ['flow', MAX_FIELD_CHARS],
  ['machine', MAX_FIELD_CHARS],
  ['slot', MAX_FIELD_CHARS],
  ['runner', MAX_FIELD_CHARS],
  ['model', MAX_FIELD_CHARS],
  ['effort', MAX_FIELD_CHARS],
  ['executionTemplateId', MAX_FIELD_CHARS],
  ['qaProfileId', MAX_FIELD_CHARS],
];

/** Validate and parse a `kind: "dispatch"` interactive card payload. */
export function parseDispatchCardPayload(
  raw: Readonly<Record<string, unknown>>,
  envelope: InteractiveCardEnvelope,
): InteractiveDispatchCard | null {
  if (!hasOnlyDispatchKeys(raw)) return null;
  const transport = readOptionalDispatchTransport(raw);
  const allowDirectDispatch = readOptionalDispatchBoolean(raw, 'allowDirectDispatch');
  if (!transport.ok || !allowDirectDispatch.ok) return null;

  const card: InteractiveDispatchCard = {
    ...envelope,
    kind: 'dispatch',
    ...(transport.value !== undefined ? { transport: transport.value } : {}),
    ...(allowDirectDispatch.value !== undefined
      ? { allowDirectDispatch: allowDirectDispatch.value }
      : {}),
  };

  for (const [field, maxLength] of DISPATCH_STRING_FIELDS) {
    const parsed = readOptionalDispatchString(raw, field, maxLength);
    if (!parsed.ok) return null;
    if (parsed.value !== undefined) {
      card[field] = parsed.value;
    }
  }

  return card;
}

/** Format an operator's dispatch-card confirmation as a concise reply for the native session. */
export function formatDispatchCardReply(
  card: InteractiveDispatchCard,
  selection: InteractiveDispatchSelection,
): string {
  const fields: Array<[string, string | undefined]> = [
    ['Project', selection.project],
    ['Task', selection.task],
    ['Flow', selection.flow],
    ['Transport', selection.transport],
    ['Template', selection.executionTemplateId],
    ['QA profile', selection.qaProfileId],
    ['Runner', selection.runner],
    ['Model', selection.model],
    ['Effort', selection.effort],
    ['Machine', selection.machine],
    ['Slot', selection.slot],
    ['Note', selection.note],
  ];
  const lines = fields
    .map(([label, value]) => [label, value?.trim()] as const)
    .filter((entry): entry is readonly [string, string] => Boolean(entry[1]))
    .map(([label, value]) => `- ${label}: ${value}`);

  if (lines.length === 0) {
    return `Dispatch settings — ${card.title}: Confirmed defaults`;
  }
  return [`Dispatch settings — ${card.title}`, ...lines].join('\n');
}
