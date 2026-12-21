/** Reads a drop artifact's bytes, verified against its manifest `sha256`. */
export type DropMarkdownRead = (
  url: string,
  sha256: string,
  signal: AbortSignal,
) => Promise<Uint8Array>;

export type DropMarkdownState =
  | { status: 'idle' }
  | { status: 'loading'; key: string }
  | { status: 'ready'; key: string; text: string }
  | { status: 'error'; key: string; message: string };

interface DropMarkdownRequest {
  key: string;
  url: string;
  sha256: string;
}

/**
 * Fetches one markdown drop at a time. A new key aborts the previous read, and a settled read
 * whose key is no longer current is dropped, so a slow earlier drop never overwrites a later one.
 */
export class DropMarkdownLoader {
  state: DropMarkdownState = { status: 'idle' };
  private abort: AbortController | undefined;
  private request: DropMarkdownRequest | undefined;

  constructor(
    private readonly read: DropMarkdownRead,
    private readonly onChange: () => void,
  ) {}

  /** The text once it is read. */
  get text(): string | undefined {
    return this.state.status === 'ready' ? this.state.text : undefined;
  }

  /** Starts reading `request` unless it is already the current request. */
  load(request: DropMarkdownRequest): void {
    if (this.request?.key === request.key) return;
    this.start(request);
  }

  /** Reads the current request again after an error. */
  retry(): void {
    if (this.request && this.state.status === 'error') this.start(this.request);
  }

  reset(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.request = undefined;
    if (this.state.status === 'idle') return;
    this.state = { status: 'idle' };
    this.onChange();
  }

  private start(request: DropMarkdownRequest): void {
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    this.request = request;
    this.set({ status: 'loading', key: request.key });
    this.read(request.url, request.sha256, abort.signal).then(
      (bytes) => {
        if (this.isCurrent(abort, request))
          this.set({ status: 'ready', key: request.key, text: new TextDecoder().decode(bytes) });
      },
      (error: unknown) => {
        if (this.isCurrent(abort, request))
          this.set({
            status: 'error',
            key: request.key,
            message: error instanceof Error ? error.message : String(error),
          });
      },
    );
  }

  private isCurrent(abort: AbortController, request: DropMarkdownRequest): boolean {
    return !abort.signal.aborted && this.request === request;
  }

  private set(state: DropMarkdownState): void {
    this.state = state;
    this.onChange();
  }
}
