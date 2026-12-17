// claude-requests.ts: the Claude runner's open control requests and its question mapping.
import type { NativeSessionEvent } from '@farmslot/protocol';

type JsonRecord = Record<string, unknown>;
type NativeQuestion = NonNullable<NonNullable<NativeSessionEvent['request']>['questions']>[number];

const record = (value: unknown): JsonRecord =>
  value !== null && typeof value === 'object' ? (value as JsonRecord) : {};

/**
 * Requests the runner raised and still waits on, each with the turn that raised it. A request
 * leaves when it is answered, when the runner cancels it, or when its turn is interrupted.
 */
export function createClaudePendingRequests() {
  const open = new Map<string, { request: JsonRecord; turn: number }>();
  return {
    get size() {
      return open.size;
    },
    add: (id: string, request: JsonRecord, turn: number) => void open.set(id, { request, turn }),
    get: (id: string) => open.get(id)?.request,
    has: (id: string) => open.has(id),
    delete: (id: string) => open.delete(id),
    /** An interrupted turn abandons the questions it asked; the runner never reads their answers. */
    abandonTurn(turn: number) {
      for (const [id, entry] of open) if (entry.turn === turn) open.delete(id);
    },
  };
}

/** `AskUserQuestion` input as native questions. Claude indexes answers by the question text. */
export function claudeQuestions(input: JsonRecord): NativeQuestion[] {
  return list(input.questions).flatMap(({ question, options, multiSelect }) =>
    typeof question === 'string'
      ? [
          {
            id: question,
            prompt: question,
            options: list(options).flatMap(claudeOption),
            multiSelect: multiSelect === true,
          },
        ]
      : [],
  );
}

const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);

function claudeOption({ label, description }: JsonRecord) {
  if (typeof label !== 'string') return [];
  return [typeof description === 'string' ? { label, description } : { label }];
}
