/** A client that never resizes still gets its redraw after this delay. */
export const REDRAW_FALLBACK_MS = 1_500;
/** A resize this long after the join no longer asks for a redraw. */
export const REDRAW_PENDING_MS = 10_000;

/** Waits before each further try of a redraw that failed. */
export const REDRAW_RETRY_MS = [250, 1_000];

/** Tries a redraw again after a failure, for as long as somebody still wants it. */
export async function redrawWithRetry(
  redraw: () => Promise<void>,
  wanted: () => boolean,
  waits: readonly number[] = REDRAW_RETRY_MS,
): Promise<void> {
  for (const wait of waits) {
    if (!wanted()) return;
    try {
      await redraw();
      return;
    } catch (error) {
      console.warn(`[terminal] redraw failed, trying again in ${wait} ms: ${String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  if (wanted()) await redraw();
}

interface PendingRedraw {
  /** Stops whichever timer the entry currently holds. */
  stop: () => void;
  expiresAt: number;
}

/**
 * tmux does not redraw for a viewer joining a running PTY, so a redraw is requested once the
 * viewer can show it: right after its own first resize is answered (Command Center drops PTY
 * output until then), or after a fallback delay for a client that does not resize. A resize
 * within the pending window still redraws after the fallback, for a client that sized late.
 */
export function createTerminalRedraws<Client extends object>(redraw: (key: string) => void) {
  const pending = new WeakMap<Client, Map<string, PendingRedraw>>();
  const forClient = (client: Client) => {
    let keys = pending.get(client);
    if (!keys) pending.set(client, (keys = new Map()));
    return keys;
  };
  const timeout = (run: () => void, ms: number) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  };
  /** Forgets a viewer's pending redraw: it left, sized up, or its window ended. */
  function cancel(client: Client, key: string): void {
    const keys = pending.get(client);
    const entry = keys?.get(key);
    if (!keys || !entry) return;
    entry.stop();
    keys.delete(key);
  }
  return {
    /** The viewer joined a running PTY. */
    expect(client: Client, key: string): void {
      cancel(client, key);
      const expiresAt = Date.now() + REDRAW_PENDING_MS;
      const entry: PendingRedraw = {
        expiresAt,
        stop: timeout(() => {
          redraw(key);
          // Kept only until the window ends, for a resize that arrives late.
          entry.stop = timeout(() => cancel(client, key), Math.max(0, expiresAt - Date.now()));
        }, REDRAW_FALLBACK_MS),
      };
      forClient(client).set(key, entry);
    },
    /** The viewer's resize for `key` was answered; undefined when no PTY was resized. */
    afterResize(client: Client, key: string | undefined): void {
      const entry = key === undefined ? undefined : pending.get(client)?.get(key);
      if (key === undefined || !entry) return;
      cancel(client, key);
      if (Date.now() > entry.expiresAt) return;
      // Starts after this resize's response is sent, so the output reaches a ready client.
      // Queued as an entry, so a viewer that leaves before it runs still cancels it.
      const immediate = setImmediate(() => {
        pending.get(client)?.delete(key);
        redraw(key);
      });
      forClient(client).set(key, {
        expiresAt: entry.expiresAt,
        stop: () => clearImmediate(immediate),
      });
    },
    cancel,
    /** The client disconnected: every redraw it still waits for is dropped. */
    cancelAll(client: Client): void {
      for (const entry of pending.get(client)?.values() ?? []) entry.stop();
      pending.delete(client);
    },
    /** Redraws still pending for a client; an expired one is not kept. */
    pendingCount(client: Client): number {
      return pending.get(client)?.size ?? 0;
    },
  };
}
