import { html, nothing } from 'lit';

import { GatewayRequestError } from '../../gateway-client.js';

import { errorHelp } from './project-packs-model.js';

export interface PanelError {
  code?: string;
  message: string;
  runs?: string[];
}

export function panelError(error: unknown): PanelError {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof GatewayRequestError)) return { message };
  const { code, details } = error;
  const runs =
    details && typeof details === 'object' && 'runs' in details && Array.isArray(details.runs)
      ? details.runs.filter((run) => typeof run === 'string')
      : undefined;
  return { code, message, ...(runs ? { runs } : {}) };
}

/** What went wrong, what it means and what to do about it. */
export function renderImportError(error?: PanelError, url?: string) {
  if (!error) return nothing;
  const { title, help } = errorHelp(error.code);
  return html`<div
    class="box bad"
    role="alert"
    data-testid="import-error"
    data-code=${error.code ?? 'UNKNOWN'}
  >
    <h3>${title}</h3>
    ${help ? html`<p>${help}</p>` : nothing}
    ${error.message.split('\n').map((line) => html`<div>${line}</div>`)}
    ${error.code === 'SOURCE_AUTH' && url ? html`<pre>git ls-remote ${url}</pre>` : nothing}
    ${error.runs?.map(
      (run) => html`<div><a href=${`#run/${encodeURIComponent(run)}`}>Run ${run}</a></div>`,
    )}
  </div>`;
}
