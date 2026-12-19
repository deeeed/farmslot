// ADR-080 A3.1: tmux panes a native chat depends on. Metadata only: a link never grants input.
import { isNativeSessionId } from './native-session-links.js';

export const SESSION_TMUX_LINK_ROLES = ['dev-server', 'metro', 'review', 'shell', 'other'] as const;
export type SessionTmuxLinkRole = (typeof SESSION_TMUX_LINK_ROLES)[number];

export interface SessionTmuxLink {
  executionNodeId: string;
  tmuxSession: string;
  window?: string;
  pane?: string;
  role: SessionTmuxLinkRole;
  label?: string;
  source: 'auto' | 'manual';
  attachedAt: string;
}

/** `unknown` when the node has no current pane inventory; never guessed from pane text. */
export type SessionTmuxLiveness = 'live' | 'dead' | 'missing' | 'unknown';
export type SessionTmuxLinkView = SessionTmuxLink & { liveness: SessionTmuxLiveness };

export type SessionTmuxLinkTarget = Pick<SessionTmuxLink, 'tmuxSession' | 'window' | 'pane'> & {
  executionNodeId?: string;
};
export type SessionTmuxLinkInput = SessionTmuxLinkTarget & {
  role?: SessionTmuxLinkRole;
  label?: string;
};

export interface NativeSessionTmuxLinksUpdateParams {
  sessionId: string;
  executionNodeId?: string;
  add?: SessionTmuxLinkInput[];
  /** Removing an `auto` link dismisses it, so it is not linked again by itself. */
  remove?: SessionTmuxLinkTarget[];
}

export interface NativeSessionTmuxLinksUpdateResult {
  sessionId: string;
  executionNodeId: string;
  tmuxLinks: SessionTmuxLink[];
}

export const SESSION_TMUX_LINK_CAP = 8;
const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// tmux itself replaces `.` and `:` in session names, so a name holding them can never match.
const TMUX_SESSION_RE = /^[A-Za-z0-9_@%+=][A-Za-z0-9_@%+= -]{0,127}$/;
const WINDOW_RE = /^\d{1,6}$/;
const PANE_RE = /^(?:\d{1,6}|%\d{1,9})$/;
const LABEL_MAX = 80;

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** Canonical identity used for dedup and for `dismissedAutoLinks`. */
export function sessionTmuxLinkKey(link: SessionTmuxLinkTarget): string {
  return `tmux:${link.executionNodeId ?? 'local'}/${link.tmuxSession}:${link.window ?? ''}.${link.pane ?? ''}`;
}

/** The session's node, and the machine id tmux inventory uses for the gateway host. */
export interface LinkNodes {
  session: string;
  gateway: string;
}

function parseTarget(
  value: unknown,
  nodes: LinkNodes,
  allowed: readonly string[],
): Result<SessionTmuxLinkTarget & { executionNodeId: string; raw: Record<string, unknown> }> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, error: 'each tmux link must be an object' };
  const raw: Record<string, unknown> = { ...value };
  const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
  if (unknown) return { ok: false, error: `${unknown} is not a tmux link field` };
  const named = raw.executionNodeId ?? nodes.session;
  const executionNodeId = named === 'local' ? nodes.gateway : named;
  if (typeof executionNodeId !== 'string' || !NODE_RE.test(executionNodeId))
    return { ok: false, error: 'tmux link executionNodeId must be a node id' };
  const { tmuxSession, window, pane } = raw;
  if (typeof tmuxSession !== 'string' || !TMUX_SESSION_RE.test(tmuxSession))
    return { ok: false, error: 'tmuxSession must be a tmux session name' };
  const optional = (part: unknown, pattern: RegExp): part is string | undefined =>
    part === undefined || (typeof part === 'string' && pattern.test(part));
  if (!optional(window, WINDOW_RE) || !optional(pane, PANE_RE))
    return { ok: false, error: 'window is a tmux index, pane an index or a %id' };
  if (pane !== undefined && window === undefined && !pane.startsWith('%'))
    return { ok: false, error: 'a pane index needs its window' };
  return {
    ok: true,
    value: {
      executionNodeId,
      tmuxSession,
      ...(window !== undefined ? { window } : {}),
      ...(pane !== undefined ? { pane } : {}),
      raw,
    },
  };
}

const TARGET_KEYS = ['executionNodeId', 'tmuxSession', 'window', 'pane'];

function parseLink(
  value: unknown,
  nodes: LinkNodes,
  stamp: Pick<SessionTmuxLink, 'source' | 'attachedAt'>,
  extraKeys: readonly string[] = [],
): Result<SessionTmuxLink> {
  const target = parseTarget(value, nodes, [...TARGET_KEYS, 'role', 'label', ...extraKeys]);
  if (!target.ok) return target;
  const { raw, ...link } = target.value;
  const role = SESSION_TMUX_LINK_ROLES.find((known) => known === (raw.role ?? 'other'));
  if (!role)
    return { ok: false, error: `role must be one of ${SESSION_TMUX_LINK_ROLES.join(', ')}` };
  const { label } = raw;
  if (
    label !== undefined &&
    (typeof label !== 'string' || label.length > LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label))
  )
    return { ok: false, error: `label must be one line of at most ${LABEL_MAX} characters` };
  return {
    ok: true,
    value: { ...link, role, ...(label?.trim() ? { label: label.trim() } : {}), ...stamp },
  };
}

/** A stored link, checked when the durable record is loaded. */
export function isSessionTmuxLink(value: unknown): value is SessionTmuxLink {
  if (!value || typeof value !== 'object') return false;
  const { source, attachedAt, executionNodeId } = value as Partial<SessionTmuxLink>;
  if ((source !== 'auto' && source !== 'manual') || typeof attachedAt !== 'string') return false;
  if (typeof executionNodeId !== 'string') return false;
  return parseLink(
    value,
    { session: executionNodeId, gateway: executionNodeId },
    { source, attachedAt },
    ['source', 'attachedAt'],
  ).ok;
}

export interface SessionTmuxLinksState {
  tmuxLinks: SessionTmuxLink[];
  dismissedAutoLinks: string[];
}

const UPDATE_KEYS = new Set(['sessionId', 'executionNodeId', 'add', 'remove']);

export function normalizeSessionTmuxLinksTarget(
  value: unknown,
): Result<{ sessionId: string; executionNodeId: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, error: 'Expected tmux link parameters' };
  const input: Record<string, unknown> = { ...value };
  const unknown = Object.keys(input).find((key) => !UPDATE_KEYS.has(key));
  if (unknown) return { ok: false, error: `Unknown parameter ${unknown}` };
  const node = input.executionNodeId ?? 'local';
  if (!isNativeSessionId(input.sessionId))
    return { ok: false, error: 'sessionId must be a lowercase session UUID' };
  if (typeof node !== 'string' || !NODE_RE.test(node))
    return { ok: false, error: 'executionNodeId must be a node id' };
  return { ok: true, value: { sessionId: input.sessionId, executionNodeId: node } };
}

/**
 * Applies one edit. `derivedAuto` holds the auto links currently shown for the session, which are
 * not stored: removing one records its dismissal. An add over the cap is an error, never a cut.
 */
export function applySessionTmuxLinksUpdate(
  current: SessionTmuxLinksState,
  params: Pick<NativeSessionTmuxLinksUpdateParams, 'add' | 'remove'>,
  context: { nodes: LinkNodes; at: string; derivedAuto?: readonly SessionTmuxLink[] },
): Result<SessionTmuxLinksState> {
  const { add = [], remove = [] } = params;
  if (!Array.isArray(add) || !Array.isArray(remove))
    return { ok: false, error: 'add and remove must be arrays' };
  if (add.length + remove.length === 0) return { ok: false, error: 'Nothing to add or remove' };
  let links = [...current.tmuxLinks];
  const dismissed = new Set(current.dismissedAutoLinks);
  const auto = new Set(
    [...(context.derivedAuto ?? []), ...links.filter((link) => link.source === 'auto')].map(
      sessionTmuxLinkKey,
    ),
  );
  for (const item of remove) {
    const target = parseTarget(item, context.nodes, TARGET_KEYS);
    if (!target.ok) return target;
    const key = sessionTmuxLinkKey(target.value);
    if (auto.has(key)) dismissed.add(key);
    links = links.filter((link) => sessionTmuxLinkKey(link) !== key);
  }
  for (const item of add) {
    const parsed = parseLink(item, context.nodes, {
      source: 'manual',
      attachedAt: context.at,
    });
    if (!parsed.ok) return parsed;
    const key = sessionTmuxLinkKey(parsed.value);
    dismissed.delete(key);
    const existing = links.findIndex((link) => sessionTmuxLinkKey(link) === key);
    if (existing >= 0) links[existing] = parsed.value;
    else links.push(parsed.value);
  }
  if (links.length > SESSION_TMUX_LINK_CAP)
    return { ok: false, error: `A session links at most ${SESSION_TMUX_LINK_CAP} tmux panes` };
  return { ok: true, value: { tmuxLinks: links, dismissedAutoLinks: [...dismissed] } };
}

/** Stored links first, then auto links that are neither stored nor dismissed, up to the cap. */
export function visibleSessionTmuxLinks(
  state: Partial<SessionTmuxLinksState>,
  derivedAuto: readonly SessionTmuxLink[],
): SessionTmuxLink[] {
  const links = [...(state.tmuxLinks ?? [])];
  const seen = new Set([...links.map(sessionTmuxLinkKey), ...(state.dismissedAutoLinks ?? [])]);
  for (const link of derivedAuto) {
    const key = sessionTmuxLinkKey(link);
    if (links.length >= SESSION_TMUX_LINK_CAP || seen.has(key)) continue;
    seen.add(key);
    links.push(link);
  }
  return links;
}
