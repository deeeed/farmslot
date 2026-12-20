// What a pull request says about a published evidence bundle (ADR-082): one row per criterion and
// one link. Markdown from the bundle alone, so no model places a link or restates a verdict.
import { privateEvidenceTextIssue } from './evidence-private-text.js';
import type { EvidencePublication } from './evidence-publish.js';
import {
  EVIDENCE_VERDICTS,
  type EvidenceReviewBundle,
  type EvidenceVerdict,
} from './evidence-review-bundle.js';

export const EVIDENCE_PR_HEADING = '## Evidence review';

const MAX_CRITERION_TEXT = 160;
const MARKS: Record<EvidenceVerdict, string> = {
  proven: '✅',
  failed: '❌',
  missing: '⚠️',
  'scope-review': '⚠️',
  untestable: '➖',
};

export const evidenceVerdictLabel = (verdict: EvidenceVerdict): string => verdict.replace('-', ' ');

/** "2 proven, 1 failed", in a fixed order and without the zeros. */
export const tallyEvidenceVerdicts = (entries: readonly { verdict: EvidenceVerdict }[]): string[] =>
  EVIDENCE_VERDICTS.flatMap((verdict) => {
    const count = entries.filter((entry) => entry.verdict === verdict).length;
    return count ? [`${count} ${evidenceVerdictLabel(verdict)}`] : [];
  });

/** Bundle text as plain words in one table cell: no markup, mention, issue link or new row. */
function cell(value: string, limit = Infinity): string {
  const line = value.replace(/\s+/gu, ' ').trim();
  const characters = [...line];
  const short =
    characters.length > limit
      ? `${characters
          .slice(0, limit - 1)
          .join('')
          .trimEnd()}…`
      : line;
  return (
    short
      .replace(/&/gu, '&amp;')
      .replace(/</gu, '&lt;')
      .replace(/>/gu, '&gt;')
      .replace(/[\\`*_[\]|~]/gu, '\\$&')
      // A zero-width space ends what GitHub would turn into a mention, an issue link or a URL. In
      // a URL it goes before `://` or the dot: GitHub still links a host that starts with one.
      .replace(/[@#](?=\S)/gu, '$&\u200b')
      .replace(/:\/\/|(?<=www)\./giu, '\u200b$&')
  );
}

/**
 * The page's link when a reviewer outside the farm could follow it. HTTPS only, not a private
 * address, and not Farmslot Drops, whose link names the gateway; it alone keeps no `bundle.json`.
 */
function readerUrl(href: string | undefined): string | undefined {
  if (!href || !URL.canParse(href)) return undefined;
  const url = new URL(href);
  if (url.protocol !== 'https:' || privateEvidenceTextIssue(url.href)) return undefined;
  return url.href.replace(/[()]/gu, (char) => (char === '(' ? '%28' : '%29'));
}

/**
 * The one GIF a `clips` bundle may carry, beside `bundle.json` as the published layout keeps it:
 * `bundles/<id>/bundle.json` and `blobs/sha256/<hex>`. GitHub plays GIF inline, never video.
 */
function gifPreview(bundle: EvidenceReviewBundle, bundleUrl: string): string | undefined {
  for (const criterion of bundle.criteria)
    for (const entry of criterion.cases) {
      const gif = entry.clip?.gifPreview;
      if (!gif) continue;
      const url = readerUrl(new URL(`../../blobs/sha256/${gif.sha256}`, bundleUrl).href);
      return url && `![${cell(criterion.id)} preview](${url})`;
    }
  return undefined;
}

/**
 * The section a PR body gets. Without a link a reviewer can open, it has the table alone; mode
 * `off` never has one. `runPassed` is apart from the criteria: a run can prove each one and still
 * fail a later step.
 */
export function renderEvidencePrSummary(
  bundle: EvidenceReviewBundle,
  publication?: EvidencePublication,
  runPassed = true,
): string {
  const rows = bundle.criteria.map(({ id, text, verdict, cases }) => {
    const tally = tallyEvidenceVerdicts(cases).join(', ') || 'none';
    return `| ${cell(id)} | ${cell(text, MAX_CRITERION_TEXT)} | ${MARKS[verdict]} ${evidenceVerdictLabel(verdict)} | ${tally} |`;
  });
  const total = tallyEvidenceVerdicts(bundle.criteria).join(', ') || 'no criteria';
  const off = bundle.policy.mode === 'off';
  const link = off || !publication?.bundleUrl ? undefined : readerUrl(publication.reviewUrl);
  const gif =
    link && publication?.bundleUrl ? gifPreview(bundle, publication.bundleUrl) : undefined;
  return [
    EVIDENCE_PR_HEADING,
    '',
    `**${total}** at \`${bundle.repo.headSha.slice(0, 12)}\``,
    ...(runPassed ? [] : ['', '❌ The recipe run failed.']),
    ...(off ? ['', 'Evidence media is off for this pull request: verdicts only.'] : []),
    ...(rows.length
      ? ['', '| AC | Criterion | Verdict | Cases |', '| --- | --- | --- | --- |', ...rows]
      : []),
    ...(gif ? ['', gif] : []),
    ...(link ? ['', `[Open Evidence Review](${link})`] : []),
  ].join('\n');
}
