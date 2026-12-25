import { type ViewStateField, viewStateParams, viewTextField } from '@farmslot/protocol';

import {
  type InheritShellViewStateOptions,
  inheritSidebarViewState,
} from './sidebar-view-state.js';

export interface HashRouteState {
  route: string;
  params: URLSearchParams;
}

export function hashWithoutPrefix(hash: string = location.hash): string {
  return hash.replace(/^#/, '');
}

export function hashRoute(hash: string = location.hash): string {
  return hashWithoutPrefix(hash).split('?')[0] ?? '';
}

export function hashSearch(hash: string = location.hash): string {
  const queryIndex = hash.indexOf('?');
  return queryIndex >= 0 ? hash.slice(queryIndex + 1) : '';
}

export function hashParams(hash: string = location.hash): URLSearchParams {
  return new URLSearchParams(hashSearch(hash));
}

let lastRead: { hash: string; params: URLSearchParams } | undefined;

/** Renders ask for the same address many times over. Never handed out: a caller could change it. */
function readParams(hash: string): URLSearchParams {
  if (lastRead?.hash !== hash) lastRead = { hash, params: hashParams(hash) };
  return lastRead.params;
}

export function getHashParam(name: string, hash: string = location.hash): string | null {
  return readParams(hash).get(name);
}

export function readHashField<T>(field: Pick<ViewStateField<T>, 'read'>): T {
  return field.read(readParams(location.hash));
}

export function parseHashRoute(hash: string = location.hash): HashRouteState {
  return {
    route: hashRoute(hash),
    params: hashParams(hash),
  };
}

export function buildHash(route: string, params: URLSearchParams = new URLSearchParams()): string {
  const query = params.toString();
  return `#${route}${query ? `?${query}` : ''}`;
}

export function navigationHash(
  destination: string,
  currentHash = location.hash,
  options?: InheritShellViewStateOptions,
): string {
  const { route, params } = parseHashRoute(destination);
  return buildHash(route, inheritSidebarViewState(params, hashParams(currentHash), options));
}

export interface NavigationLinkState {
  sourceHref: string;
  appliedHref: string;
}

/** Re-derive inherited choices from the authored destination on every activation. */
export function prepareNavigationLink(
  href: string | null,
  previous: NavigationLinkState | undefined,
  currentUrl = location.href,
  destinationHashOverride?: string,
): NavigationLinkState | null {
  if (!href) return null;
  const sourceHref = previous?.appliedHref === href ? previous.sourceHref : href;
  const current = new URL(currentUrl);
  const target = new URL(sourceHref, current);
  if (
    target.origin !== current.origin ||
    target.pathname !== current.pathname ||
    target.search !== current.search ||
    !target.hash
  )
    return null;
  target.hash = navigationHash(destinationHashOverride ?? target.hash, current.hash);
  return { sourceHref, appliedHref: target.href };
}

/** Apply route changes at their writer, including asynchronous action completions. */
export function navigateHash(
  destination: string,
  mode: 'assign' | 'push' | 'replace' | 'replace-route' = 'assign',
  state: unknown = null,
  options?: InheritShellViewStateOptions,
): void {
  const next = navigationHash(destination, location.hash, options);
  if (next === location.hash) return;
  if (mode === 'assign') {
    location.hash = next;
    return;
  }
  history[mode === 'push' ? 'pushState' : 'replaceState'](state, '', next);
  if (
    mode === 'replace-route' &&
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function'
  ) {
    window.dispatchEvent(new Event('hashchange'));
  }
}

/** Replace this entry's private view metadata without changing its URL or shell choices. */
export function replaceHistoryEntryState(state: unknown): void {
  history.replaceState(state, '');
}

/** Context owns the route, parameter and omitted default for a persistent view choice. */
export interface ViewChoiceContext {
  route: string;
  param: string;
  defaultValue: string;
}

export function readViewChoice(context: ViewChoiceContext, hash = location.hash): string {
  const { route, params } = parseHashRoute(hash);
  return route === context.route
    ? viewTextField(context.param, context.defaultValue).read(params)
    : context.defaultValue;
}

export function viewChoiceHash(
  context: ViewChoiceContext,
  value: string,
  hash = location.hash,
): string {
  const { route, params } = parseHashRoute(hash);
  if (route !== context.route) return hash;
  return buildHash(
    route,
    viewStateParams(params, (state) =>
      state.set(viewTextField(context.param, context.defaultValue), value),
    ),
  );
}
