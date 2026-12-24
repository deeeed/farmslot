import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { readStoredArtifact } from '../../artifact-response.js';

/** The text of one artifact at a time. A saved copy shows first, and only the last file asked for. */
export class StoredTextFile implements ReactiveController {
  text = '';
  error = '';
  loading = false;
  private url = '';
  private reading?: AbortController;

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  hostConnected(): void {
    this.host.requestUpdate();
  }

  hostDisconnected(): void {
    this.show('');
  }

  /** Reads this file, or none for an empty address. `retry` reads a failed one again. */
  show(url: string, retry = false): void {
    if (url === this.url && !(retry && this.error)) return;
    this.reading?.abort();
    this.reading = undefined;
    this.url = url;
    this.text = '';
    this.error = '';
    this.loading = Boolean(url);
    if (url) void this.read(url);
  }

  private async read(url: string): Promise<void> {
    const reading = (this.reading = new AbortController());
    const apply = async (response: Response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (reading.signal.aborted) return;
      this.text = text;
      this.loading = false;
      this.host.requestUpdate();
    };
    try {
      await apply(await readStoredArtifact(url, { signal: reading.signal, onStored: apply }));
    } catch (error) {
      if (reading.signal.aborted) return;
      this.text = '';
      this.error = error instanceof Error ? error.message : String(error);
      this.loading = false;
      this.host.requestUpdate();
    }
  }
}
