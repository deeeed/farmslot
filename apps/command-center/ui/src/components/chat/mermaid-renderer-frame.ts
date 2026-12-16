// Runs inside the hidden render frame (see mermaid-sandbox.ts), under a policy that allows no
// network, so whatever a diagram's source asks for is never fetched. Built as its own bundle (a
// `?worker&url` import in mermaid-diagram.ts): it shares no chunk with the page, and the page
// never loads it or mermaid.
import { colors, fonts } from '../../styles/theme-tokens.js';
import { sanitizeHtml } from '../../utils/safe-html.js';

import { parseSvgDimensions, serialized } from './mermaid-sandbox.js';

/** `transient`: the renderer failed, not the diagram, so the page may try again later. */
export type FrameReply =
  | { svg: string; width: number; height: number }
  | { error: string; transient?: boolean };

type Mermaid = (typeof import('mermaid'))['default'];

const LOCKED_KEYS = ['theme', 'themeCSS', 'themeVariables', 'darkMode', 'fontFamily', 'htmlLabels'];

let mermaid: Promise<Mermaid> | undefined;
let renders = 0;

function loadMermaid(): Promise<Mermaid> {
  if (mermaid) return mermaid;
  const loading = import('mermaid').then(({ default: api }) => {
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      // An init directive or front matter in the source may not loosen these.
      secure: [...(api.mermaidAPI.getConfig().secure ?? []), ...LOCKED_KEYS],
      theme: 'dark',
      htmlLabels: false,
      fontFamily: fonts.mono,
      themeVariables: {
        darkMode: true,
        background: colors.bgSidebar,
        mainBkg: colors.bgCard,
        primaryColor: colors.bgCard,
        primaryTextColor: colors.textPrimary,
        primaryBorderColor: colors.accent,
        secondaryColor: colors.bgCardHover,
        tertiaryColor: colors.bgSurface,
        lineColor: colors.textSecondary,
        textColor: colors.textPrimary,
        fontFamily: fonts.mono,
        fontSize: '12px',
      },
    });
    return api;
  });
  // A failed chunk load is forgotten, so the next diagram imports again; only this attempt clears.
  loading.catch(() => {
    if (mermaid === loading) mermaid = undefined;
  });
  mermaid = loading;
  return loading;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The sanitized SVG as a standalone XML document sized to its viewBox, ready for an <img>. */
function standalone(clean: string): FrameReply {
  const svg = new DOMParser().parseFromString(clean, 'text/html').querySelector('svg');
  if (!svg) return { error: 'Mermaid did not return an SVG document' };
  const box = svg.viewBox.baseVal;
  const size =
    box && box.width > 0 && box.height > 0
      ? { width: box.width, height: box.height }
      : parseSvgDimensions(clean);
  if (!size) return { error: 'Mermaid returned an SVG without a size' };
  svg.style.removeProperty('max-width');
  svg.setAttribute('width', String(size.width));
  svg.setAttribute('height', String(size.height));
  const xml = new XMLSerializer().serializeToString(svg);
  return {
    svg: xml.includes('xmlns="http://www.w3.org/2000/svg"')
      ? xml
      : xml.replace(/^<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"'),
    ...size,
  };
}

async function render(source: string): Promise<FrameReply> {
  const api = await loadMermaid();
  const limit = api.mermaidAPI.getConfig().maxTextSize ?? 50_000;
  if (source.length > limit)
    return { error: `Mermaid diagram is too large: ${source.length} of ${limit} characters` };
  const id = `cm-mermaid-${++renders}`;
  // Invalid syntax is expected from a model: it shows as the block's status. Bad front matter
  // throws synchronously, so the call itself sits inside the try.
  try {
    const { svg } = await api.render(id, source);
    // DOMPurify's SVG allowlist keeps <image> and <feImage>. Dropping them would leave a diagram
    // with holes, so a diagram that has one shows as source instead.
    if (/<(?:image|feimage)\b/i.test(svg))
      return { error: 'Mermaid image nodes are not supported' };
    // Labels in <foreignObject> (math, HTML) do not survive sanitizing: show source, not blanks.
    if (/<foreignobject\b/i.test(svg))
      return { error: 'Mermaid HTML and math labels are not supported' };
    return standalone(sanitizeHtml(svg, { forbidTags: ['image', 'feimage'] }));
  } catch (error) {
    document.getElementById(`d${id}`)?.remove();
    return { error: message(error) };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Frame entry: take the page's port, then answer `{ id, source }` with `{ id, ...FrameReply }`. */
export function bootMermaidFrame(): void {
  window.addEventListener('message', (event) => {
    const [port] = event.ports;
    if (event.source !== window.parent || event.origin !== self.origin || !port) return;
    if (!isRecord(event.data) || event.data.type !== 'cm-mermaid-port') return;
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!isRecord(data) || typeof data.id !== 'number' || typeof data.source !== 'string') return;
      const { id, source } = data;
      void serialized(() => render(source)).then(
        (reply) => port.postMessage({ id, ...reply }),
        (error: unknown) => port.postMessage({ id, error: message(error), transient: true }),
      );
    };
  });
  window.parent.postMessage({ type: 'cm-mermaid-ready' }, self.origin);
}

// The frame's document imports this bundle; anywhere else (no parent window) it stays inert.
if (window.parent !== window) bootMermaidFrame();
