// Which tab a cdp.mjs command acts on, from the CDP target list.

// A signed-in recipe run has a tab of its own next to the slot's tab, on the same routes.
export function drivablePages(tabs, targetId = process.env.FARMSLOT_CDP_TARGET) {
  return tabs.filter((tab) => tab.type === 'page' && (!targetId || tab.id === targetId));
}

export function selectTab(tabs, hash) {
  const pages = drivablePages(tabs);
  if (!hash || hash === '-') return pages[0];
  if (hash.startsWith('@')) return pages.find((tab) => tab.id === hash.slice(1)) ?? null;
  if (hash.startsWith('id:')) return pages.find((page) => page.id === hash.slice(3)) ?? null;
  const needle = hash.startsWith('#') ? hash : `#${hash}`;
  // Intentionally no fallback to pages[0] when a hash is specified: silently
  // retargeting to another tab lets validation scripts "pass" against an
  // unrelated page or mutate the wrong one. Caller handles null → die.
  return pages.find((t) => t.url?.includes(needle)) ?? null;
}

export function selectReusableTab(tabs, url) {
  const target = new URL(url);
  const parseUrl = (value) => {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  };
  const sameOrigin = drivablePages(tabs).filter(
    (tab) => parseUrl(tab.url)?.origin === target.origin,
  );
  return (
    sameOrigin.find((tab) => {
      const current = parseUrl(tab.url);
      return current?.pathname === target.pathname && current.hash === target.hash;
    }) ??
    sameOrigin[0] ??
    null
  );
}

/**
 * Let a tab read the clipboard until the connection behind `call` closes. Browser.grantPermissions
 * would deny every permission it does not list. Without the context id, the grant would go to the
 * default context and miss a recipe's own tab.
 */
export async function grantClipboardRead(call, targetId, origin) {
  const { targetInfo } = await call('Target.getTargetInfo', { targetId });
  await call('Browser.setPermission', {
    origin,
    browserContextId: targetInfo.browserContextId,
    permission: { name: 'clipboard-read' },
    setting: 'granted',
  });
}
