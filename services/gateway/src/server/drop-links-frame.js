// Runs first in an HTML drop shown in a preview frame, before any of its own markup; drop-links.ts
// inlines it with `config`. A plain link would navigate the frame, which can show neither other
// sites nor Farmslot addresses. So a link opens a new tab, or, when it names a Command Center view
// and a host answered, asks the host to go there. `#anchors` scroll here as usual.
/* global config */
document.currentScript.remove();

const FARMSLOT = /^farmslot(?:-dev|-development|-preview)?:$/;
const VIEW_HOSTS = new Set(['view', 'drops', 'clips']);
const DROP_PATH = /^\/(?:drops|clips)\/[^/]+$/;

/** The gateway origin the host named; undefined where nobody around the frame opens links. */
let gateway;

const send = (message) => parent.postMessage({ type: config.type, v: config.v, ...message }, '*');

function clickedLink(event) {
  const link = event
    .composedPath()
    .find((node) => node instanceof Element && /^(?:a|area)$/.test(node.localName));
  const href = (link?.getAttribute('href') ?? link?.getAttribute('xlink:href'))?.trim();
  if (!href || !URL.canParse(href, link.baseURI)) return undefined;
  return { link, url: new URL(href, link.baseURI), anchor: href.startsWith('#') ? href : '' };
}

/** What to ask the host to open, or undefined for a link that only a new tab can show. */
function viewHref(url) {
  if (gateway === undefined) return undefined;
  if (FARMSLOT.test(url.protocol)) return VIEW_HOSTS.has(url.hostname) ? url.href : undefined;
  const sameGateway = url.origin === location.origin || url.origin === gateway;
  return sameGateway && DROP_PATH.test(url.pathname) ? url.pathname : undefined;
}

// First of all listeners: whatever the drop's own do, the frame itself is no longer the target.
addEventListener(
  'click',
  (event) => {
    const { link, url, anchor } = clickedLink(event) ?? {};
    if (!link || anchor || !(/^https?:$/.test(url.protocol) || FARMSLOT.test(url.protocol))) return;
    if (url.hash && url.href.split('#')[0] === location.href.split('#')[0]) return;
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  },
  true,
);

// After the drop's own listeners, which may have handled the click.
addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const { url, anchor } = clickedLink(event) ?? {};
  if (!url) return;
  if (anchor) {
    // A `<base>` would send an anchor to another page.
    if (url.href.split('#')[0] === location.href.split('#')[0]) return;
    event.preventDefault();
    location.hash = anchor;
    return;
  }
  const href = viewHref(url);
  if (!href) return;
  event.preventDefault();
  send({ kind: 'open', href });
});

addEventListener('message', ({ source, data }) => {
  if (source === parent && data?.type === config.type && data.kind === 'host')
    gateway = String(data.gateway);
});
send({ kind: 'ready' });
