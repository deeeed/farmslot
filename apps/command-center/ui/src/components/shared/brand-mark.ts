import { html, svg } from 'lit';

/** Inline Monolith F SVG mark so Command Center renders crisply on every base path and offline. */
export function renderFarmslotMarkSvg(size = 24, idPrefix = 'fs-ui') {
  const bgId = `${idPrefix}-bg`;
  const fId = `${idPrefix}-f`;
  const cartId = `${idPrefix}-cart`;
  return svg`
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width=${size}
      height=${size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      style="display:block;flex-shrink:0;"
    >
      <defs>
        <linearGradient id=${bgId} x1="0.1" y1="0" x2="0.7" y2="1">
          <stop offset="0%" stop-color="#1E202C" />
          <stop offset="55%" stop-color="#11121A" />
          <stop offset="100%" stop-color="#07080C" />
        </linearGradient>
        <linearGradient id=${fId} x1="0" y1="0" x2="0.3" y2="1">
          <stop offset="0%" stop-color="#FFFFFF" />
          <stop offset="65%" stop-color="#CBD5E1" />
          <stop offset="100%" stop-color="#94A3B8" />
        </linearGradient>
        <linearGradient id=${cartId} x1="0" y1="0" x2="1" y2="0.4">
          <stop offset="0%" stop-color="#818CF8" />
          <stop offset="100%" stop-color="#4F46E5" />
        </linearGradient>
      </defs>
      <rect
        x="2"
        y="2"
        width="60"
        height="60"
        rx="15"
        fill="url(#${bgId})"
        stroke="#FFFFFF"
        stroke-opacity="0.14"
        stroke-width="1.5"
      />
      <path
        d="M15 17a5.5 5.5 0 0 1 5.5-5.5h26A5.5 5.5 0 0 1 52 17v1a5.5 5.5 0 0 1-5.5 5.5H29a2 2 0 0 0-2 2V47a5.5 5.5 0 0 1-5.5 5.5h-1A5.5 5.5 0 0 1 15 47V17Z"
        fill="url(#${fId})"
      />
      <rect x="31" y="28" width="21" height="11" rx="5.5" fill="url(#${cartId})" />
      <circle cx="46" cy="33.5" r="2.8" fill="#00FF94" />
      <rect x="32" y="45" width="14" height="5.5" rx="2.75" fill="#FFFFFF" fill-opacity="0.18" />
    </svg>
  `;
}

export function renderFarmslotBrandLockup(size = 24, idPrefix = 'fs-ui') {
  return html`
    <span
      style="display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:14px;letter-spacing:-0.02em;color:#f8fafc;line-height:1;"
    >
      ${renderFarmslotMarkSvg(size, idPrefix)}
      <span>farmslot</span>
    </span>
  `;
}
