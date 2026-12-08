import type { BacklogSourceKind, FlowType, WorkGraphBatchNodeInput } from '@farmslot/protocol';

export type QuickDropItemKind = 'ticket' | 'github-pr' | 'github-issue' | 'url' | 'title';

export interface QuickDropParsedItem {
  kind: QuickDropItemKind;
  sourceKind: BacklogSourceKind;
  title: string;
  sourceRef?: string;
  sourceUrl?: string;
  dedupeKey: string;
  raw: string;
}

export interface QuickDropParseResult {
  items: QuickDropParsedItem[];
  duplicateCount: number;
}

export interface QuickDropFlowOption {
  value: FlowType;
  label: string;
}

export const QUICK_DROP_FLOW_OPTIONS: readonly QuickDropFlowOption[] = [
  { value: 'dev', label: 'Dev' },
  { value: 'fix-bug', label: 'Fix Bug' },
  { value: 'review-pr', label: 'Review PR' },
];

const GITHUB_PR_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^\s]*)?(?:\?[^\s]*)?(?:#[^\s]*)?(?:\s+[-—–:]?\s*(.+))?$/i;

const GITHUB_ISSUE_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:\/[^\s]*)?(?:\?[^\s]*)?(?:#[^\s]*)?(?:\s+[-—–:]?\s*(.+))?$/i;

const TICKET_KEY_RE = /^([A-Za-z][A-Za-z0-9]{1,15}-\d+)(?:\s*(?:[:—–-]\s*|\s+)(.+))?$/;

const GENERIC_URL_RE = /^(https?:\/\/\S+)(?:\s+[-—–:]?\s*(.+))?$/i;

function stripBulletPrefix(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, '')
    .trim();
}

function splitQuickDropTokens(input: string): string[] {
  const tokens: string[] = [];
  for (const rawLine of input.split(/\r?\n/)) {
    const cleanedLine = stripBulletPrefix(rawLine);
    if (!cleanedLine) continue;
    for (const part of cleanedLine.split(',')) {
      const token = stripBulletPrefix(part);
      if (token) tokens.push(token);
    }
  }
  return tokens;
}

function normalizeUrlBase(rawUrl: string): string {
  return rawUrl.replace(/[),.;]+$/, '');
}

function parseSingleQuickDropToken(token: string): QuickDropParsedItem | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  const prMatch = GITHUB_PR_RE.exec(trimmed);
  if (prMatch) {
    const owner = prMatch[1]!;
    const repo = prMatch[2]!;
    const num = prMatch[3]!;
    const extraTitle = prMatch[4]?.trim();
    const canonicalUrl = `https://github.com/${owner}/${repo}/pull/${num}`;
    const sourceRef = `${owner}/${repo}#${num}`;
    return {
      kind: 'github-pr',
      sourceKind: 'github',
      title: extraTitle || `PR #${num} (${owner}/${repo})`,
      sourceRef,
      sourceUrl: canonicalUrl,
      dedupeKey: `github-pr:${owner.toLowerCase()}/${repo.toLowerCase()}#${num}`,
      raw: trimmed,
    };
  }

  const issueMatch = GITHUB_ISSUE_RE.exec(trimmed);
  if (issueMatch) {
    const owner = issueMatch[1]!;
    const repo = issueMatch[2]!;
    const num = issueMatch[3]!;
    const extraTitle = issueMatch[4]?.trim();
    const canonicalUrl = `https://github.com/${owner}/${repo}/issues/${num}`;
    const sourceRef = `${owner}/${repo}#${num}`;
    return {
      kind: 'github-issue',
      sourceKind: 'github',
      title: extraTitle || `Issue #${num} (${owner}/${repo})`,
      sourceRef,
      sourceUrl: canonicalUrl,
      dedupeKey: `github-issue:${owner.toLowerCase()}/${repo.toLowerCase()}#${num}`,
      raw: trimmed,
    };
  }

  const ticketMatch = TICKET_KEY_RE.exec(trimmed);
  if (ticketMatch) {
    const key = ticketMatch[1]!.toUpperCase();
    const extraTitle = ticketMatch[2]?.trim();
    return {
      kind: 'ticket',
      sourceKind: 'jira',
      title: extraTitle || key,
      sourceRef: key,
      dedupeKey: `ticket:${key.toLowerCase()}`,
      raw: trimmed,
    };
  }

  const urlMatch = GENERIC_URL_RE.exec(trimmed);
  if (urlMatch) {
    const cleanUrl = normalizeUrlBase(urlMatch[1]!);
    const extraTitle = urlMatch[2]?.trim();
    let fallbackRef = cleanUrl;
    try {
      const parsed = new URL(cleanUrl);
      fallbackRef = `${parsed.hostname}${parsed.pathname}`.replace(/\/$/, '');
    } catch {
      fallbackRef = cleanUrl;
    }
    return {
      kind: 'url',
      sourceKind: 'manual',
      title: extraTitle || fallbackRef,
      sourceRef: fallbackRef,
      sourceUrl: cleanUrl,
      dedupeKey: `url:${cleanUrl.toLowerCase()}`,
      raw: trimmed,
    };
  }

  const normalizedTitle = trimmed.replace(/\s+/g, ' ');
  return {
    kind: 'title',
    sourceKind: 'manual',
    title: normalizedTitle,
    dedupeKey: `title:${normalizedTitle.toLowerCase()}`,
    raw: trimmed,
  };
}

export function parseQuickDropInput(
  rawInput: string,
  options?: { existingRefs?: ReadonlySet<string> },
): QuickDropParseResult {
  const tokens = splitQuickDropTokens(rawInput);
  const seen = new Set<string>();
  const existing = new Set(
    [...(options?.existingRefs ?? [])].map((entry) => entry.trim().toLowerCase()).filter(Boolean),
  );
  const items: QuickDropParsedItem[] = [];
  let duplicateCount = 0;

  for (const token of tokens) {
    const parsed = parseSingleQuickDropToken(token);
    if (!parsed) continue;
    const refMatch = parsed.sourceRef && existing.has(parsed.sourceRef.trim().toLowerCase());
    if (seen.has(parsed.dedupeKey) || refMatch) {
      duplicateCount += 1;
      continue;
    }
    seen.add(parsed.dedupeKey);
    items.push(parsed);
  }

  return { items, duplicateCount };
}

export function quickDropKindLabel(kind: QuickDropItemKind): string {
  switch (kind) {
    case 'ticket':
      return 'Ticket';
    case 'github-pr':
      return 'GitHub PR';
    case 'github-issue':
      return 'GitHub Issue';
    case 'url':
      return 'URL';
    case 'title':
      return 'Task';
  }
}

export function buildQuickDropBatchItems(options: {
  items: readonly QuickDropParsedItem[];
  project: string;
  flowType: FlowType;
  pinnedSlotId?: string | null;
  startingOrder?: number;
}): WorkGraphBatchNodeInput[] {
  const baseOrder = options.startingOrder ?? 0;
  const pinnedSlotId = options.pinnedSlotId?.trim() || undefined;
  return options.items.map((item, index) => ({
    kind: 'backlog',
    ...(pinnedSlotId ? { pinnedSlotId } : {}),
    laneOrder: baseOrder + (index + 1) * 10,
    createBacklog: {
      project: options.project,
      title: item.title,
      sourceKind: item.sourceKind,
      ...(item.sourceRef ? { sourceRef: item.sourceRef } : {}),
      ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
      flowType: options.flowType,
      status: 'ready',
    },
  }));
}
