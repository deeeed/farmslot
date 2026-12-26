/** Evidence access for the QA validator: the worker's live artifacts or the captured bundle. */
export interface QaCompletionIO {
  text(name: string, optional?: boolean): Promise<string | undefined>;
  file(name: string, nonempty?: boolean): Promise<string>;
  head(): Promise<string>;
  base(sha: string): Promise<void>;
}

/** Reads artifacts as JSON; a missing optional one is undefined. */
export function jsonReader(io: QaCompletionIO) {
  return async (name: string, optional = false): Promise<unknown> => {
    const text = await io.text(name, optional);
    return text === undefined ? undefined : JSON.parse(text);
  };
}
