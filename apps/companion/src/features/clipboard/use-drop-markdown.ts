import { useEffect, useRef, useState } from 'react';

import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';

import { fetchDropMarkdown } from './clipboard-model';

export type DropMarkdownState =
  | { status: 'loading' }
  | { status: 'ready'; text: string }
  | { status: 'error'; message: string };

/**
 * The markdown text of one drop revision (`contentUrl` + manifest `sha256`). A changed URL,
 * revision or headers, or unmount, aborts the read in flight, and only the current read may set
 * state. `retry` reads again after an error.
 */
export function useDropMarkdown(
  contentUrl: string | undefined,
  sha256: string,
  authHeaders: GatewayHttpAuthHeaders | undefined,
) {
  const [result, setResult] = useState<{ key: string; state: DropMarkdownState }>();
  const [attempt, setAttempt] = useState(0);
  // Headers arrive as a new object each render; their content, not identity, keys the read.
  const headers = useRef(authHeaders);
  headers.current = authHeaders;
  const headersKey = JSON.stringify(authHeaders ?? {});
  const key = `${contentUrl ?? ''}\0${sha256}\0${headersKey}\0${attempt}`;

  useEffect(() => {
    if (!contentUrl) return;
    const abort = new AbortController();
    fetchDropMarkdown(contentUrl, sha256, headers.current, abort.signal).then(
      (text) => {
        if (!abort.signal.aborted) setResult({ key, state: { status: 'ready', text } });
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        setResult({ key, state: { status: 'error', message } });
      },
    );
    return () => abort.abort();
  }, [contentUrl, key, sha256]);

  // A result for an earlier URL or attempt is stale: show loading until the current read settles.
  const state: DropMarkdownState = result?.key === key ? result.state : { status: 'loading' };
  return { state, retry: () => setAttempt((value) => value + 1) };
}
