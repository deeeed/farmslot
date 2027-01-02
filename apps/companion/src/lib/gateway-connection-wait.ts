export function connectionWaitTerminalError(
  pausedForBackground: boolean,
  lastConnectionError: string | null,
): string | null {
  if (pausedForBackground) return 'Gateway paused while app is in the background';
  if (lastConnectionError?.startsWith('Authentication failed:')) return lastConnectionError;
  return null;
}

export interface ConnectionWaitTarget {
  readonly disposed: boolean;
  readonly pausedForBackground: boolean;
  readonly lastConnectionError: string | null;
  isConnected(): boolean;
  connect(): void;
  onConnectionChange(
    callback: (state: 'connecting' | 'connected' | 'disconnected') => void,
  ): () => void;
}

export function waitForGatewayConnected(
  target: ConnectionWaitTarget,
  timeout: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Resource read aborted'));
  if (target.disposed) return Promise.reject(new Error('Client disconnected'));
  if (target.pausedForBackground)
    return Promise.reject(new Error('Gateway paused while app is in the background'));
  if (target.isConnected()) return Promise.resolve();

  target.connect();

  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      const detail = target.lastConnectionError ? ` Last error: ${target.lastConnectionError}` : '';
      finish(new Error(`Gateway did not connect within ${timeout}ms.${detail}`));
    }, timeout);
    const abort = () => finish(new Error('Resource read aborted'));
    signal?.addEventListener('abort', abort, { once: true });

    unsubscribe = target.onConnectionChange((state) => {
      if (state === 'connected') finish();
      if (state === 'disconnected') {
        const terminalError = connectionWaitTerminalError(
          target.pausedForBackground,
          target.lastConnectionError,
        );
        if (terminalError) finish(new Error(terminalError));
      }
    });

    if (target.isConnected()) finish();
  });
}
