// Layout findings of a drop review: what a static frame measured at one width, and the private
// record of which findings are open, sent, dismissed or resolved across versions of the drop.
import {
  boundedNumber,
  boundedText,
  DROP_REVIEW_LIMITS,
  DROP_REVIEW_VERSION,
  type DropDomTarget,
  dropTargetLabel,
  isDropTag,
  parseDropDomTarget,
  strictFields,
} from './drop-review.js';

/** Widths every review checks, in CSS px. */
export const DROP_LAYOUT_WIDTHS = [390, 1440] as const;

export const DROP_LAYOUT_RULES = ['page-overflow', 'clipped', 'overlap'] as const;
export type DropLayoutRule = (typeof DROP_LAYOUT_RULES)[number];

export const DROP_LAYOUT_SIDES = ['left', 'right', 'top', 'bottom'] as const;
export type DropLayoutSide = (typeof DROP_LAYOUT_SIDES)[number];

/** One layout problem at one viewport width, grouped by rule, target and width. */
export interface DropLayoutFinding {
  rule: DropLayoutRule;
  width: number;
  target: DropDomTarget;
  /** How far the content is out, cut off or covered, in CSS px. */
  px: number;
  side?: DropLayoutSide;
  /** Page position of the evidence: the target, or the covered part of it. */
  box: { x: number; y: number; width: number; height: number };
  /** What covers the target (`overlap`). */
  by?: Pick<DropDomTarget, 'tag' | 'id' | 'section' | 'quote'>;
}

/** Why a check stopped early. An incomplete check never resolves a finding. */
export const DROP_LAYOUT_LIMITS_HIT = ['nodes', 'time', 'unstable', 'findings'] as const;
export type DropLayoutLimitHit = (typeof DROP_LAYOUT_LIMITS_HIT)[number];

export interface DropLayoutReport {
  width: number;
  height: number;
  complete: boolean;
  reason?: DropLayoutLimitHit;
  findings: DropLayoutFinding[];
}

/** All a review frame may tell its host. */
export type DropReviewEvent =
  | { v: 1; kind: 'target'; cause: 'pick'; target: DropDomTarget }
  | {
      v: 1;
      kind: 'target';
      cause: 'reveal';
      /** The `ref` of the reveal command this answers. */
      ref: number;
      match: 'unique' | 'ambiguous' | 'missing';
      /** Present for a unique match: the target as it stands in this version. */
      target?: DropDomTarget;
    }
  | { v: 1; kind: 'layout'; report: DropLayoutReport };

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && values.some((entry) => entry === value);
}

function parseBox(value: unknown): DropLayoutFinding['box'] | undefined {
  const max = DROP_REVIEW_LIMITS.pixels;
  const fields = strictFields(value, ['x', 'y', 'width', 'height']);
  if (!fields || !boundedNumber(fields.x, max, -max) || !boundedNumber(fields.y, max, -max))
    return undefined;
  if (!boundedNumber(fields.width, max) || !boundedNumber(fields.height, max)) return undefined;
  return { x: fields.x, y: fields.y, width: fields.width, height: fields.height };
}

function parseCover(value: unknown): DropLayoutFinding['by'] {
  const { id, quote } = DROP_REVIEW_LIMITS;
  const fields = strictFields(value, ['tag'], ['id', 'section', 'quote']);
  if (!fields || !isDropTag(fields.tag)) return undefined;
  if (fields.id !== undefined && !boundedText(fields.id, id)) return undefined;
  if (fields.section !== undefined && !boundedText(fields.section, id)) return undefined;
  if (fields.quote !== undefined && !boundedText(fields.quote, quote)) return undefined;
  return {
    tag: fields.tag,
    ...(fields.id && { id: fields.id }),
    ...(fields.section && { section: fields.section }),
    ...(fields.quote && { quote: fields.quote }),
  };
}

export function parseDropLayoutFinding(value: unknown): DropLayoutFinding | undefined {
  const max = DROP_REVIEW_LIMITS.pixels;
  const fields = strictFields(value, ['rule', 'width', 'target', 'px', 'box'], ['side', 'by']);
  if (!fields || !oneOf(DROP_LAYOUT_RULES, fields.rule)) return undefined;
  const target = parseDropDomTarget(fields.target);
  const box = parseBox(fields.box);
  if (!target || !box) return undefined;
  if (!boundedNumber(fields.width, max, 1) || !boundedNumber(fields.px, max)) return undefined;
  if (fields.side !== undefined && !oneOf(DROP_LAYOUT_SIDES, fields.side)) return undefined;
  const by = fields.by === undefined ? undefined : parseCover(fields.by);
  if (fields.by !== undefined && !by) return undefined;
  return {
    rule: fields.rule,
    width: fields.width,
    target,
    px: fields.px,
    box,
    ...(fields.side && { side: fields.side }),
    ...(by && { by }),
  };
}

function parseReport(value: unknown): DropLayoutReport | undefined {
  const { pixels, findings: most } = DROP_REVIEW_LIMITS;
  const fields = strictFields(value, ['width', 'height', 'complete', 'findings'], ['reason']);
  if (!fields || typeof fields.complete !== 'boolean' || !Array.isArray(fields.findings))
    return undefined;
  const { width, height, complete, reason } = fields;
  if (!boundedNumber(width, pixels, 1) || !boundedNumber(height, pixels)) return undefined;
  if (reason !== undefined && !oneOf(DROP_LAYOUT_LIMITS_HIT, reason)) return undefined;
  // A check is complete exactly when nothing stopped it.
  if (complete !== (reason === undefined) || fields.findings.length > most) return undefined;
  const findings: DropLayoutFinding[] = [];
  for (const entry of fields.findings) {
    const finding = parseDropLayoutFinding(entry);
    if (!finding || finding.width !== width) return undefined;
    findings.push(finding);
  }
  return { width, height, complete, findings, ...(reason && { reason }) };
}

/** The message, or undefined when any part is unknown, oversized, nonfinite or malformed. */
export function parseDropReviewEvent(value: unknown): DropReviewEvent | undefined {
  const fields = strictFields(value, ['v', 'kind'], ['cause', 'ref', 'match', 'target', 'report']);
  if (!fields || fields.v !== DROP_REVIEW_VERSION) return undefined;
  if (fields.kind === 'layout') {
    if (!strictFields(value, ['v', 'kind', 'report'])) return undefined;
    const report = parseReport(fields.report);
    return report && { v: 1, kind: 'layout', report };
  }
  if (fields.kind !== 'target') return undefined;
  const target = fields.target === undefined ? undefined : parseDropDomTarget(fields.target);
  if (fields.cause === 'pick') {
    if (!strictFields(value, ['v', 'kind', 'cause', 'target']) || !target) return undefined;
    return { v: 1, kind: 'target', cause: 'pick', target };
  }
  const { ref, match } = fields;
  if (fields.cause !== 'reveal' || 'report' in fields) return undefined;
  if (!boundedNumber(ref, Number.MAX_SAFE_INTEGER)) return undefined;
  if (!oneOf(['unique', 'ambiguous', 'missing'], match)) return undefined;
  if ((match === 'unique') !== (target !== undefined)) return undefined;
  return { v: 1, kind: 'target', cause: 'reveal', ref, match, ...(target && { target }) };
}

/**
 * One sentence a reader can act on, with the measured pixels. `quote` wraps what comes from the
 * page itself; pass `dropLiteral` for text that goes into a Markdown message.
 */
export function describeDropFinding(
  finding: DropLayoutFinding,
  quote: (text: string) => string = (text) => text,
): string {
  const named = (target: NonNullable<DropLayoutFinding['by']>) =>
    quote(`${dropTargetLabel(target)}${target.quote ? ` "${target.quote}"` : ''}`);
  const at = `At ${Math.round(finding.width)} px, `;
  const px = `${Math.round(finding.px)} px`;
  const target = named(finding.target);
  if (finding.rule === 'page-overflow')
    return `${at}${target} runs ${px} past the page and makes it scroll sideways.`;
  if (finding.rule === 'clipped')
    return `${at}${target} is cut off by ${px}${finding.side ? ` at the ${finding.side}` : ''}.`;
  return `${at}${finding.by ? named(finding.by) : 'another element'} covers ${px} of ${target}.`;
}

// ── Findings across versions ───────────────────────────────────────────────────────────────────

export interface DropLayoutEntry {
  /** Stable while the finding is followed, also when its element moves between versions. */
  key: string;
  finding: DropLayoutFinding;
  /** The version it was last measured on. */
  sha256: string;
  /** The version it was measured on when a session confirmed taking it. */
  sentSha?: string;
  /** Hidden on this version only. */
  dismissedSha?: string;
  /** The newer version whose complete check at this width no longer had it. */
  resolvedSha?: string;
}

/** Private to one workspace (gateway and principal), like the notes themselves. */
export function dropLayoutStorageKey(scope: string, dropId: string): string {
  return `farmslot.drop-layout.v1:${scope}:${dropId}`;
}

export function dropFindingKey(finding: DropLayoutFinding): string {
  const { id, path } = finding.target;
  return `${Math.round(finding.width)}|${finding.rule}|${id ? `#${id}` : path.join('.')}`;
}

/** Ways the same problem can show in two versions, strictest first. */
const SAME: ReadonlyArray<(a: DropDomTarget, b: DropDomTarget) => boolean> = [
  (a, b) => (a.id ?? '') === (b.id ?? '') && a.path.join() === b.path.join() && a.quote === b.quote,
  (a, b) => a.id !== undefined && a.id === b.id,
  (a, b) => a.quote !== undefined && a.quote === b.quote,
  (a, b) => a.path.join() === b.path.join(),
];

export interface DropLayoutUpdate {
  report: DropLayoutReport;
  /** The version the report measured. */
  version: string;
  /** Keys of findings that are in the draft: they stay until the reader or a new version acts. */
  queued: ReadonlySet<string>;
  /** Widths still being checked; untracked findings at any other width are dropped. */
  widths: ReadonlySet<number>;
}

/**
 * The record after a check. Found again: updated, keeping its key. Not found: resolved only when
 * the check is complete, at the same width and on a newer version; otherwise it stays as it was.
 */
export function applyDropLayoutReport(
  entries: readonly DropLayoutEntry[],
  { report, version, queued, widths }: DropLayoutUpdate,
): DropLayoutEntry[] {
  const followed = (entry: DropLayoutEntry) =>
    queued.has(entry.key) || (entry.sentSha !== undefined && !entry.resolvedSha);
  const elsewhere = entries.filter(
    (entry) =>
      entry.finding.width !== report.width &&
      (widths.has(entry.finding.width) || followed(entry) || entry.dismissedSha === version),
  );
  const before = new Set(entries.filter((entry) => entry.finding.width === report.width));
  const matched = new Map<DropLayoutFinding, DropLayoutEntry>();
  for (const same of SAME)
    for (const finding of report.findings) {
      if (matched.has(finding)) continue;
      const old = [...before].find(
        (entry) =>
          entry.finding.rule === finding.rule &&
          entry.finding.target.tag === finding.target.tag &&
          same(entry.finding.target, finding.target),
      );
      if (!old) continue;
      before.delete(old);
      matched.set(finding, old);
    }
  const left = [...before].flatMap((entry) => {
    if (!report.complete || entry.resolvedSha === version) return [entry];
    if (entry.resolvedSha) return [];
    if (entry.sha256 !== version) return [{ ...entry, resolvedSha: version }];
    return followed(entry) ? [entry] : [];
  });
  const keys = new Set([...left, ...matched.values()].map((entry) => entry.key));
  const found = report.findings.map((finding): DropLayoutEntry => {
    const old = matched.get(finding);
    let key = old?.key ?? dropFindingKey(finding);
    if (!old) while (keys.has(key)) key += '+';
    keys.add(key);
    return {
      key,
      finding,
      sha256: version,
      // Back after it was resolved: a new problem, not the one already sent.
      ...(old?.sentSha && !old.resolvedSha && { sentSha: old.sentSha }),
      ...(old?.dismissedSha === version && { dismissedSha: version }),
    };
  });
  return [...elsewhere, ...found, ...left];
}

/**
 * Marks findings sent, each on the version its note was about, which a republish can have left
 * behind. Only for a confirmed receipt (see `dropNotesDelivery`).
 */
export function markDropFindingsSent(
  entries: readonly DropLayoutEntry[],
  sent: ReadonlyMap<string, string>,
): DropLayoutEntry[] {
  return entries.map((entry) => {
    const sentSha = sent.get(entry.key);
    return sentSha ? { ...entry, sentSha } : entry;
  });
}

export type DropFindingStatus = 'open' | 'queued' | 'sent' | 'dismissed' | 'resolved';

/** The version the entry was last settled or measured on: news about any other is unverified. */
export const dropFindingVersion = ({ resolvedSha, sha256 }: DropLayoutEntry) =>
  resolvedSha ?? sha256;

/** `sent` lasts for the version it was sent on; found again on a newer one, it is open again. */
export function dropFindingStatus(
  entry: DropLayoutEntry,
  version: string,
  queued: ReadonlySet<string>,
): DropFindingStatus {
  if (entry.resolvedSha) return 'resolved';
  if (queued.has(entry.key)) return 'queued';
  if (entry.dismissedSha === version) return 'dismissed';
  return entry.sentSha === entry.sha256 ? 'sent' : 'open';
}

/** The saved record; whatever is not a valid entry is left out. */
export function parseDropLayoutEntries(raw: string | null | undefined): DropLayoutEntry[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt record is unreadable either way; the next check rebuilds it.
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((value: unknown) => {
    const versions = ['sentSha', 'dismissedSha', 'resolvedSha'] as const;
    const fields = strictFields(value, ['key', 'finding', 'sha256'], versions);
    const finding = fields && parseDropLayoutFinding(fields.finding);
    if (!fields || !finding || typeof fields.key !== 'string') return [];
    if (typeof fields.sha256 !== 'string') return [];
    const entry: DropLayoutEntry = { key: fields.key, finding, sha256: fields.sha256 };
    for (const name of versions) {
      const version = fields[name];
      if (typeof version === 'string') entry[name] = version;
    }
    return [entry];
  });
}
