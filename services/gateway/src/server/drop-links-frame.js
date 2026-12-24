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

const message = (fields) => ({ type: config.type, v: config.v, ...fields });

// Both are bound now, so the drop's scripts can neither reach the port nor fake a click: a click
// elsewhere in the host page does not activate this frame.
const { port1, port2 } = new MessageChannel();
const send = port1.postMessage.bind(port1);
const isActive = Object.getOwnPropertyDescriptor(UserActivation.prototype, 'isActive').get.bind(
  navigator.userActivation,
);

function clickedLink(event) {
  const link = event
    .composedPath()
    .find((node) => node instanceof Element && /^(?:a|area)$/.test(node.localName));
  const href = (link?.getAttribute('href') ?? link?.getAttribute('xlink:href'))?.trim();
  if (!href || !URL.canParse(href, link.baseURI)) return undefined;
  const url = new URL(href, link.baseURI);
  const samePage = url.hash && url.href.split('#')[0] === location.href.split('#')[0];
  return { link, url, samePage, anchor: href.startsWith('#') ? href : '' };
}

/** What to ask the host to open, or undefined for a link that only a new tab can show. */
function viewHref(url) {
  if (gateway === undefined) return undefined;
  if (FARMSLOT.test(url.protocol)) return VIEW_HOSTS.has(url.hostname) ? url.href : undefined;
  const sameGateway = url.origin === location.origin || url.origin === gateway;
  if (!sameGateway || url.username || url.password) return undefined;
  if (DROP_PATH.test(url.pathname)) return url.pathname;
  // Command Center itself, at a view: the host takes that view's `farmslot://` address.
  return url.pathname === '/' && !url.search && url.hash
    ? `farmslot://view/${url.hash}`
    : undefined;
}

// First of all listeners: whatever the drop's own do, the frame itself is no longer the target.
addEventListener(
  'click',
  (event) => {
    const { link, url, samePage, anchor } = clickedLink(event) ?? {};
    if (!link) return;
    if (anchor || samePage) {
      // Also under a `<base target="_blank">`.
      link.setAttribute('target', '_self');
      return;
    }
    if (!/^https?:$/.test(url.protocol) && !FARMSLOT.test(url.protocol)) return;
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  },
  true,
);

// After the drop's own listeners, which may have handled the click.
addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const { url, samePage, anchor } = clickedLink(event) ?? {};
  if (!url || samePage) return;
  if (anchor) {
    // A `<base href>` would send it to another page.
    event.preventDefault();
    location.hash = anchor;
    return;
  }
  const href = viewHref(url);
  if (!href || !isActive()) return;
  event.preventDefault();
  send(message({ kind: 'open', href }));
});

port1.onmessage = ({ data }) => {
  gateway = data.gateway;
};
addEventListener('load', () => parent.postMessage(message({ kind: 'loaded' }), '*'));
parent.postMessage(message({ kind: 'ready' }), '*', [port2]);
