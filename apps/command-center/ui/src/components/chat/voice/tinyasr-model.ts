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

/** One tab at a time reads, saves or deletes the files, so a check never acts on another's copy. */
async function withCacheLock<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return await navigator.locks.request(CACHE, { signal }, work);
}

const isHeld = async (cache: Cache): Promise<boolean> =>
  (await Promise.all(FILES.map((file) => cache.match(file.url)))).every(Boolean);

export interface LocalVoiceModelFiles {
  model: Uint8Array;
  vad: Uint8Array;
}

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
  async refresh(): Promise<void> {
    let next: LocalVoiceModelState;
    try {
      const held = await withCacheLock(async () => isHeld(await caches.open(CACHE)));
      next = { status: held ? 'ready' : 'missing' };
    } catch (error) {
      next = { status: 'missing', error: storageProblem(error) };
    }
    // A download that started meanwhile reports for itself, and the reason one failed stays.
    if (!this.abort && next.status !== this.current.status) this.set(next);
  }

  async download(): Promise<void> {
    if (this.abort) return;
    const abort = new AbortController();
    this.abort = abort;
    this.set({ status: 'downloading', receivedBytes: 0 });
    let next: LocalVoiceModelState = { status: 'ready' };
    try {
      const files: { url: string; bytes: Uint8Array<ArrayBuffer> }[] = [];
      let finished = 0;
      for (const file of FILES) {
        const bytes = await fetchPinned(file, abort.signal, (received) =>
          this.set({ status: 'downloading', receivedBytes: finished + received }),
        );
        files.push({ url: file.url, bytes });
        finished += file.bytes;
      }
      await withCacheLock(async () => {
        const cache = await caches.open(CACHE);
        // Another tab was faster: its checked copy is not put at risk.
        if (await isHeld(cache)) return;
        // Both or neither: half a model would take space that Delete does not offer to free.
        try {
          for (const { url, bytes } of files) await cache.put(url, new Response(bytes));
          abort.signal.throwIfAborted();
        } catch (error) {
          await caches.delete(CACHE);
          throw error;
        }
      }, abort.signal);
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
      await withCacheLock(() => caches.delete(CACHE));
      this.set({ status: 'missing' });
    } catch (error) {
      this.set({ status: 'missing', error: storageProblem(error) });
    }
  }

  /**
   * The packed files, checked against their pins again because storage can be damaged. `null` when
   * they must be downloaded; the state then says why.
   */
  async read(): Promise<LocalVoiceModelFiles | null> {
    if (this.abort) return null;
    const files = await withCacheLock(async () => {
      const cache = await caches.open(CACHE);
      if (!(await isHeld(cache))) return null;
      const read = async (file: PinnedFile): Promise<Uint8Array | null> => {
        const bytes = new Uint8Array((await (await cache.match(file.url))?.arrayBuffer()) ?? []);
        return (await matchesPin(bytes, file)) ? bytes : null;
      };
      const [model, vad] = await Promise.all([
        read(TINYASR_ENGLISH_FILES.model),
        read(TINYASR_ENGLISH_FILES.vad),
      ]);
      if (model && vad) return { model, vad };
      await caches.delete(CACHE);
      return 'damaged' as const;
    });
    if (files && files !== 'damaged') return files;
    if (files === 'damaged')
      this.set({
        status: 'missing',
        error: 'The saved voice model is damaged. Download it again.',
      });
    else if (!this.abort && this.current.status !== 'missing') this.set({ status: 'missing' });
    return null;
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
