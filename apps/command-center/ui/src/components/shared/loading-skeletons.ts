import { html, type TemplateResult } from 'lit';

import './hydrating-placeholder.js';

const shape = (width: string, kind: 'line' | 'row' = 'line') =>
  html`<farm-skeleton kind=${kind} width=${width}></farm-skeleton>`;

/** A conversation whose messages have not arrived: a prompt, then the answer under it. */
export function renderChatSkeleton(message: string): TemplateResult {
  return html`<farm-hydrating data-skeleton="chat" message=${message}>
    ${shape('46%', 'row')}${shape('88%')}${shape('94%')}${shape('61%')}
    ${shape('34%', 'row')}${shape('90%')}${shape('72%')}
  </farm-hydrating>`;
}

// The page's reset clears a host's own padding, so these two state theirs.
/** A text file whose content has not arrived. */
export function renderFileSkeleton(message: string): TemplateResult {
  return html`<farm-hydrating data-skeleton="file" style="padding:16px" message=${message}>
    ${['38%', '64%', '57%', '82%', '49%', '73%', '30%', '66%'].map((width) => shape(width))}
  </farm-hydrating>`;
}

/** An image whose bytes have not arrived. */
export function renderImageSkeleton(message: string): TemplateResult {
  return html`<farm-hydrating data-skeleton="image" style="padding:16px" message=${message}>
    <farm-skeleton width="100%" .height=${180}></farm-skeleton>
  </farm-hydrating>`;
}
