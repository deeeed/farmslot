// Pure helpers for drawing chat Mermaid diagrams in isolation. Mermaid renders inside a hidden
// srcdoc iframe whose Content-Security-Policy allows no network at all, so nothing a diagram's
// source says (image nodes, actor icons, CSS from any diagram type) can make the browser fetch.
// The result comes back as SVG text and is shown as an image, which runs no script and loads
// nothing either.

import { putCapped } from '../../utils/capped-map.js';

const NONCE = /^[0-9a-f]{32}$/;

function checkedNonce(nonce: string): string {
  if (!NONCE.test(nonce)) throw new Error('Mermaid frame nonce must be 32 lowercase hex digits');
  return nonce;
}

/** The render frame's policy: its own module scripts and inline styles, data: images and fonts. */
export const MERMAID_RENDERER_CSP = (nonce: string) =>
  "default-src 'none'; base-uri 'none'; form-action 'none'; " +
  `script-src 'self' 'nonce-${checkedNonce(nonce)}'; style-src 'unsafe-inline'; ` +
  'img-src data:; font-src data:;';

const attribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The frame document: the policy first, then the renderer as an external same-origin module. A
 * srcdoc frame also inherits the page's policy, and the desktop app's allows no inline script.
 */
export function buildRendererSrcdoc(moduleUrl: string, nonce: string): string {
  return (
    `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${MERMAID_RENDERER_CSP(nonce)}" />` +
    `<script type="module" nonce="${nonce}" src="${attribute(moduleUrl)}"></script>` +
    '</head><body></body></html>'
  );
}

/** An SVG document as an image URL: an <img> draws it without scripts or network. */
export function svgToImageDataUrl(xmlSvg: string): string {
  const svg = xmlSvg.trim();
  if (!svg.startsWith('<svg')) throw new Error('Mermaid did not return an SVG document');
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const positive = (value: number) => (Number.isFinite(value) && value > 0 ? value : undefined);

/** The root SVG's size: its viewBox, else plain numeric width and height attributes. */
export function parseSvgDimensions(xmlSvg: string): { width: number; height: number } | null {
  const root = /^\s*<svg\b[^>]*>/i.exec(xmlSvg)?.[0] ?? '';
  const attr = (name: string) => new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(root)?.[1];
  const box = attr('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const width = positive(box?.[2] ?? NaN) ?? positive(Number(attr('width')));
  const height = positive(box?.[3] ?? NaN) ?? positive(Number(attr('height')));
  return width && height ? { width, height } : null;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs `task` after every task queued before it. Mermaid keeps one database per diagram type (C4
 * shares one across renders), so one render must not interleave with another.
 */
export function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  // The queue only orders tasks: each caller still gets its own task's rejection from `run`.
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

type ViewState = { view: 'diagram' | 'source'; wrap: boolean };
const VIEW_STATE_LIMIT = 100;
/** The reader's Diagram/Source and Wrap choice by source: a streamed message re-creates blocks. */
const viewStates = new Map<string, ViewState>();
export const viewStateFor = (source: string) => viewStates.get(source);
export const rememberViewState = (source: string, state: ViewState) =>
  putCapped(viewStates, source, state, VIEW_STATE_LIMIT);
