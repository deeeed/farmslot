import type { TmuxWorkerRef } from '../rpc/tmux.js';

import {
  COMPANION_NATIVE_QUERY_PARAMETERS,
  nativeFileHasWorkerPin,
} from './view-links-companion.js';
import { isSafeNativeFileViewPath, VIEW_ID_RE } from './view-links-companion-path.js';
import {
  normalizeViewAliasRoute,
  PRIVATE_VIEW_QUERY_PARAMETERS,
  validViewRoute,
  VIEW_QUERY_PARAMETERS,
} from './view-links-schema.js';

const CONTROL_OR_SPACE_RE = /[\s\\\u0000-\u001f]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f]/;
const COMPANION_SCHEME_RE = /^farmslot:\/\/(.*)$/i;

export interface ParsedCompanionLink {
  pathname: string;
  params: Record<string, string | string[]>;
  workerSelection?: TmuxWorkerRef;
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseWorkerRefParam(raw: string | null): TmuxWorkerRef | null {
  if (!raw || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) return null;
  let parsed = tryParseJson(raw);
  if (!parsed) {
    try {
      parsed = tryParseJson(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof record[key] === 'string' && record[key] ? record[key] : undefined;
  const nodeId = str('nodeId');
  const session = str('session');
  const target = str('target');
  if (!nodeId || !session || !target) return null;
  const window = str('window');
  const windowName = str('windowName');
  const pane = str('pane');
  const paneId = str('paneId');
  return {
    nodeId,
    session,
    target,
    ...(window ? { window } : {}),
    ...(windowName ? { windowName } : {}),
    ...(pane ? { pane } : {}),
    ...(paneId ? { paneId } : {}),
  };
}

function parseCompanionPathSegments(rawPathPart: string): string[] | null {
  if (!rawPathPart || rawPathPart.includes('@')) return null;
  const firstSlash = rawPathPart.indexOf('/');
  const firstSegment = firstSlash >= 0 ? rawPathPart.slice(0, firstSlash) : rawPathPart;
  if (firstSegment.includes(':') || firstSegment.toLowerCase() === 'view') return null;
  if (/%2f|%5c|%2e%2e/i.test(rawPathPart)) return null;

  const trimmedPath = rawPathPart.startsWith('/') ? rawPathPart.slice(1) : rawPathPart;
  const normalized = trimmedPath.endsWith('/') ? trimmedPath.slice(0, -1) : trimmedPath;
  if (!normalized || normalized.includes('//')) return null;

  const segments: string[] = [];
  for (const segment of normalized.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (!decoded || !VIEW_ID_RE.test(decoded)) return null;
    segments.push(decoded);
  }
  return segments;
}

function parseCompanionQueryParams(rawQuery: string): {
  search: URLSearchParams;
  params: Record<string, string | string[]>;
} | null {
  try {
    if (rawQuery) decodeURIComponent(rawQuery);
  } catch {
    return null;
  }
  const search = new URLSearchParams(rawQuery);
  const params: Record<string, string | string[]> = {};
  for (const [key, entry] of search) {
    if (CONTROL_CHAR_RE.test(entry) || PRIVATE_VIEW_QUERY_PARAMETERS.has(key)) return null;
    if (!VIEW_QUERY_PARAMETERS.has(key) && !COMPANION_NATIVE_QUERY_PARAMETERS.has(key)) return null;
    const existing = params[key];
    if (existing === undefined) params[key] = entry;
    else if (Array.isArray(existing)) existing.push(entry);
    else params[key] = [existing, entry];
  }
  return { search, params };
}

/**
 * Parse and validate an inbound Companion native deep link (`farmslot:///plan?tab=graph` or
 * `farmslot://workspace/run/r1/timeline`). Rejects credentials, ports, fragments, traversal,
 * private parameters, and unregistered query parameters.
 */
export function parseCompanionNativeLink(value: unknown): ParsedCompanionLink | null {
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    CONTROL_OR_SPACE_RE.test(value) ||
    value.includes('#')
  ) {
    return null;
  }
  const rest = COMPANION_SCHEME_RE.exec(value)?.[1];
  if (!rest) return null;
  const queryIndex = rest.indexOf('?');
  const rawPathPart = queryIndex >= 0 ? rest.slice(0, queryIndex) : rest;
  const rawQuery = queryIndex >= 0 ? rest.slice(queryIndex + 1) : '';
  const segments = parseCompanionPathSegments(rawPathPart);
  if (!segments) return null;
  const parsedQuery = parseCompanionQueryParams(rawQuery);
  if (!parsedQuery) return null;

  const pathname = `/${segments.join('/')}`;
  if (/^\/run\/[^/]+$/.test(pathname) && parsedQuery.search.has('runId')) return null;
  if (
    pathname === '/native-file' &&
    (nativeFileHasWorkerPin(parsedQuery.search) ||
      !isSafeNativeFileViewPath(parsedQuery.search.get('path')))
  )
    return null;

  let workerSelection: TmuxWorkerRef | undefined;
  if (pathname === '/terminal/worker') {
    const parsedWorker = parseWorkerRefParam(
      parsedQuery.search.get('workerRef') ?? parsedQuery.search.get('worker'),
    );
    if (!parsedWorker) return null;
    workerSelection = parsedWorker;
  }

  return {
    pathname,
    params: parsedQuery.params,
    ...(workerSelection ? { workerSelection } : {}),
  };
}

export function resolveDesktopFallbackFromCompanionLink(
  parsed: ParsedCompanionLink,
): string | null {
  const { pathname, params } = parsed;
  const one = (key: string): string => {
    const value = params[key];
    return typeof value === 'string' ? value : '';
  };

  const evidenceMatch = /^\/evidence\/([^/]+)$/.exec(pathname);
  if (evidenceMatch && !one('evidence')) {
    const candidate = `#run/${evidenceMatch[1] ?? ''}?panel=evidence&tab=evidence`;
    return validViewRoute(candidate) ? candidate : null;
  }

  const slotMatch = /^\/workspace\/slot\/([^/]+)\/slot$/.exec(pathname);
  if (slotMatch && one('runId')) {
    const runId = one('runId');
    if (!VIEW_ID_RE.test(runId)) return null;
    const out = new URLSearchParams();
    out.set('runId', runId);
    for (const [key, value] of Object.entries(params)) {
      if (key === 'runId' || !VIEW_QUERY_PARAMETERS.has(key)) continue;
      for (const entry of Array.isArray(value) ? value : [value]) out.append(key, entry);
    }
    // Companion called the attempt's file `artifact`.
    const file = out.get('artifact');
    if (file && out.get('recipeRun') && !out.get('recipeArtifact')) {
      out.set('recipeArtifact', file);
      out.delete('artifact');
    }
    const candidate = normalizeViewAliasRoute(`#slot/${slotMatch[1] ?? ''}?${out.toString()}`);
    return validViewRoute(candidate) ? candidate : null;
  }

  return null;
}
