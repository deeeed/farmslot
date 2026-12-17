// ADR-079 section 4: pure helpers behind the Companion linked-work sheet.
import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionLinksUpdateResult,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  type NativeSessionWorkLinksRemoval,
  parseNativeSessionSearchQuery,
} from '@farmslot/protocol';

export type LinkKind = 'pr' | 'ticket' | 'run' | 'drop';

export const LINK_KIND_PLACEHOLDER: Readonly<Record<LinkKind, string>> = {
  pr: 'PR URL, owner/name#123, or #123',
  ticket: 'ABC-123 or jira:ABC-123',
  run: 'Run id',
  drop: 'Drop id',
};

export type LinkedWorkHref =
  | { pathname: '/run/[id]'; params: { id: string } }
  | { pathname: '/drops'; params: { drop: string } };

export interface LinkedWorkRow {
  key: string;
  kind: LinkKind;
  label: string;
  auto: boolean;
  /** An in-app screen for runs and drops, the web URL for PRs and tickets. */
  target: { href: LinkedWorkHref } | { url: string } | null;
  remove: NativeSessionWorkLinksRemoval;
}

/** One typed value for the chosen kind, validated with the shared search qualifier grammar. */
export function linkInputForKind(
  kind: LinkKind,
  raw: string,
  defaultRepo?: string,
): { ok: true; add: NativeSessionWorkLinksInput } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value) return { ok: false, error: `Enter a ${kind} to link.` };
  const qualifier = kind === 'drop' ? 'artifact' : kind;
  const parsed = parseNativeSessionSearchQuery(`${qualifier}:${value.replace(/\s+/g, '')}`);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const query = parsed.value;
  if (kind === 'pr' && query.pr) {
    const repo = query.pr.repo ?? defaultRepo;
    if (!repo) return { ok: false, error: 'Give the PR as owner/name#number or a PR URL.' };
    const host = query.pr.host ?? 'github.com';
    const number = query.pr.number;
    return {
      ok: true,
      add: { prs: [{ host, repo, number, url: `https://${host}/${repo}/pull/${number}` }] },
    };
  }
  if (kind === 'ticket' && query.ticket) {
    const split = query.ticket.indexOf(':');
    const tracker = split > 0 ? query.ticket.slice(0, split) : 'jira';
    return { ok: true, add: { tickets: [{ tracker, key: query.ticket.slice(split + 1) }] } };
  }
  if (kind === 'run' && query.run) return { ok: true, add: { runIds: [query.run] } };
  if (kind === 'drop' && query.artifact) return { ok: true, add: { dropIds: [query.artifact] } };
  return { ok: false, error: `Not a ${kind} link.` };
}

export function linkedWorkRows(links: NativeSessionWorkLinks | undefined): LinkedWorkRow[] {
  const rows: LinkedWorkRow[] = [];
  for (const pr of links?.prs ?? []) {
    rows.push({
      key: `pr:${pr.host}/${pr.repo}#${pr.number}`,
      kind: 'pr',
      label: `${pr.repo}#${pr.number}`,
      auto: pr.source === 'auto',
      target: { url: pr.url },
      remove: { prs: [{ host: pr.host, repo: pr.repo, number: pr.number }] },
    });
  }
  for (const ticket of links?.tickets ?? []) {
    rows.push({
      key: `ticket:${ticket.tracker}:${ticket.key}`,
      kind: 'ticket',
      label: ticket.key,
      auto: ticket.source === 'auto',
      target: ticket.url ? { url: ticket.url } : null,
      remove: { tickets: [{ tracker: ticket.tracker, key: ticket.key }] },
    });
  }
  for (const id of links?.runIds ?? []) {
    rows.push({
      key: `run:${id}`,
      kind: 'run',
      label: `Run ${id.slice(0, 8)}`,
      auto: false,
      target: { href: { pathname: '/run/[id]', params: { id } } },
      remove: { runIds: [id] },
    });
  }
  for (const id of links?.dropIds ?? []) {
    rows.push({
      key: `drop:${id}`,
      kind: 'drop',
      label: `Drop ${id.slice(0, 8)}`,
      auto: false,
      target: { href: { pathname: '/drops', params: { drop: id } } },
      remove: { dropIds: [id] },
    });
  }
  return rows;
}

export function requestNativeSessionLinksUpdate(
  client: { request<T>(method: string, params?: unknown): Promise<T> },
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  change: { add?: NativeSessionWorkLinksInput; remove?: NativeSessionWorkLinksRemoval },
): Promise<NativeSessionLinksUpdateResult> {
  return client.request<NativeSessionLinksUpdateResult>(Methods.NATIVE_SESSION_LINKS_UPDATE, {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    ...change,
  });
}
