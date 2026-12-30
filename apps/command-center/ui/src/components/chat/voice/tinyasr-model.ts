// The English TinyASR model in this browser: a pinned download kept in Cache storage.
import type { ReactiveController, ReactiveControllerHost } from 'lit';

const RELEASE =
  'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/';

/**
 * Copied from the catalog in `@siteed/tinyasr.rn`, so the page knows the size and address without
 * loading the engine; a test compares them. Companion downloads the same recognizer.
 */
export const TINYASR_ENGLISH_FILES = {
  model: {
    url: `${RELEASE}en-ru-uk.tzf.gz`,
    bytes: 33_400_935,
    sha256: '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53',
  },
  vad: {
    url: `${RELEASE}silero_vad.onnx.gz`,
    bytes: 1_936_861,
    sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13',
  },
} as const;

type PinnedFile = (typeof TINYASR_ENGLISH_FILES)[keyof typeof TINYASR_ENGLISH_FILES];

const FILES: readonly PinnedFile[] = Object.values(TINYASR_ENGLISH_FILES);
export const TINYASR_ENGLISH_BYTES = FILES.reduce((total, file) => total + file.bytes, 0);
export const TINYASR_ENGLISH_SIZE = `${Math.round(TINYASR_ENGLISH_BYTES / 1e6)} MB`;

/** Not a `farmslot-shell:` name: the shell worker drops those with every build. */
const CACHE = 'farmslot-voice-model';

export type LocalVoiceModelState =
  | { status: 'checking' }
  | { status: 'missing'; error?: string }
  | { status: 'downloading'; receivedBytes: number }
  | { status: 'ready' };

async function matchesPin(bytes: Uint8Array<ArrayBuffer>, file: PinnedFile): Promise<boolean> {
  if (bytes.length !== file.bytes) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('') === file.sha256;
}

async function fetchPinned(
  file: PinnedFile,
  signal: AbortSignal,
  onBytes: (received: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const name = file.url.slice(RELEASE.length);
  const response = await fetch(file.url, { signal, credentials: 'omit', cache: 'no-store' });
  if (!response.ok || !response.body)
    throw new Error(`Downloading ${name} failed (HTTP ${response.status}).`);
  const bytes = new Uint8Array(file.bytes);
  let received = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (received + value.length > file.bytes) {
      await reader.cancel();
      throw new Error(`${name} is larger than the pinned file. Nothing was saved.`);
    }
    bytes.set(value, received);
    received += value.length;
    onBytes(received);
  }
  if (received !== file.bytes) throw new Error(`Downloading ${name} stopped early. Try again.`);
  if (!(await matchesPin(bytes, file)))
    throw new Error(`${name} does not match its pinned SHA-256. Nothing was saved.`);
  return bytes;
}

class LocalVoiceModel {
  private current: LocalVoiceModelState = { status: 'checking' };
  private readonly listeners = new Set<() => void>();
  private abort: AbortController | null = null;

  get state(): LocalVoiceModelState {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private set(state: LocalVoiceModelState): void {
    this.current = state;
    for (const listener of this.listeners) listener();
  }

  /** Looks in the cache again: another tab or the browser may have changed it. */
  async refresh(): Promise<boolean> {
    if (this.abort) return false;
    let held: boolean;
    try {
      const cache = await caches.open(CACHE);
      const matches = await Promise.all(FILES.map((file) => cache.match(file.url)));
      held = matches.every(Boolean);
    } catch (error) {
      if (!this.abort) this.set({ status: 'missing', error: storageProblem(error) });
      return false;
    }
    if (this.abort) return false;
    // Keeps the reason a download failed on screen.
    if (held) this.set({ status: 'ready' });
    else if (this.current.status !== 'missing') this.set({ status: 'missing' });
    return held;
  }

  async download(): Promise<void> {
    if (this.abort) return;
    const abort = new AbortController();
    this.abort = abort;
    this.set({ status: 'downloading', receivedBytes: 0 });
    let next: LocalVoiceModelState = { status: 'ready' };
    try {
      const cache = await caches.open(CACHE);
      let finished = 0;
      for (const file of FILES) {
        if (!(await cache.match(file.url))) {
          const bytes = await fetchPinned(file, abort.signal, (received) =>
            this.set({ status: 'downloading', receivedBytes: finished + received }),
          );
          abort.signal.throwIfAborted();
          await cache.put(file.url, new Response(bytes));
        }
        finished += file.bytes;
      }
    } catch (error) {
      next = abort.signal.aborted
        ? { status: 'missing' }
        : { status: 'missing', error: storageProblem(error) };
    }
    this.abort = null;
    this.set(next);
  }

  cancelDownload(): void {
    this.abort?.abort();
  }

  async remove(): Promise<void> {
    if (this.abort) return;
    try {
      await caches.delete(CACHE);
      this.set({ status: 'missing' });
    } catch (error) {
      this.set({ status: 'missing', error: storageProblem(error) });
    }
  }

  /** The packed files, checked against their pins again because storage can be damaged. */
  async read(): Promise<{ model: Uint8Array; vad: Uint8Array }> {
    const cache = await caches.open(CACHE);
    const read = async (file: PinnedFile): Promise<Uint8Array> => {
      const held = await cache.match(file.url);
      const bytes = held && new Uint8Array(await held.arrayBuffer());
      if (bytes && (await matchesPin(bytes, file))) return bytes;
      await cache.delete(file.url);
      const error = 'The English voice model is missing or damaged. Download it again.';
      this.set({ status: 'missing', error });
      throw new Error(error);
    };
    const [model, vad] = await Promise.all([
      read(TINYASR_ENGLISH_FILES.model),
      read(TINYASR_ENGLISH_FILES.vad),
    ]);
    return { model, vad };
  }
}

function storageProblem(error: unknown): string {
  if (error instanceof DOMException && error.name === 'QuotaExceededError')
    return `This browser has no room for the ${TINYASR_ENGLISH_SIZE} model.`;
  if (error instanceof TypeError)
    return 'Could not reach the model download. Check the connection.';
  return error instanceof Error ? error.message : String(error);
}

export const localVoiceModel = new LocalVoiceModel();

/** Re-renders its host when the model is downloaded, deleted or found. */
export class LocalVoiceModelController implements ReactiveController {
  private stop?: () => void;

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  get state(): LocalVoiceModelState {
    return localVoiceModel.state;
  }

  hostConnected(): void {
    this.stop = localVoiceModel.subscribe(() => this.host.requestUpdate());
    void localVoiceModel.refresh();
  }

  hostDisconnected(): void {
    this.stop?.();
  }
}
