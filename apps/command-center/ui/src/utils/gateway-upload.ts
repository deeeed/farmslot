// An upload to a gateway /api/* endpoint that reports how much is sent, which fetch() cannot.
import { withGatewayHttpRequest } from './gateway-origin.js';

export interface GatewayUploadRequest {
  headers?: Record<string, string>;
  body: Blob;
  signal: AbortSignal;
  timeoutMs: number;
  /** Null while the browser does not know the size. */
  onSent: (fraction: number | null) => void;
  /** Each new piece of a successful answer, as it arrives. */
  onText?: (text: string, contentType: string) => void;
}

export interface GatewayUploadResponse {
  status: number;
  contentType: string;
  body: string;
}

/** The request went out and no answer came. Repeating it at once would only wait again. */
export class GatewayUploadTimeoutError extends Error {}

function send(
  url: string,
  headers: Headers,
  { body, signal, timeoutMs, onSent, onText }: GatewayUploadRequest,
): Promise<GatewayUploadResponse> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    let read = 0;
    const contentType = () => request.getResponseHeader('Content-Type') ?? '';
    const readText = () => {
      if (request.status !== 200) return;
      const text = request.responseText.slice(read);
      read = request.responseText.length;
      if (text) onText?.(text, contentType());
    };
    request.open('POST', url);
    headers.forEach((value, name) => request.setRequestHeader(name, value));
    request.timeout = timeoutMs;
    request.upload.onprogress = ({ lengthComputable, loaded, total }) =>
      onSent(lengthComputable && total > 0 ? loaded / total : null);
    request.upload.onload = () => onSent(1);
    request.onprogress = readText;
    request.onload = () => {
      readText();
      resolve({
        status: request.status,
        contentType: contentType(),
        body: request.responseText,
      });
    };
    request.onerror = () => reject(new Error('Failed to connect to the gateway.'));
    request.ontimeout = () =>
      reject(new GatewayUploadTimeoutError('The gateway did not answer in time.'));
    request.onabort = () => reject(new DOMException('The upload was cancelled.', 'AbortError'));
    request.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    request.send(body);
  });
}

export function gatewayHttpUpload(
  pathOrUrl: string,
  request: GatewayUploadRequest,
): Promise<GatewayUploadResponse> {
  return withGatewayHttpRequest(pathOrUrl, request.headers, (url, headers) =>
    send(url, headers, request),
  );
}
