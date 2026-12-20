// What a pull request says about a bundle kept in a folder: one row per criterion, from the bundle
// alone, so no model restates a verdict.
import {
  EVIDENCE_VERDICTS,
  evidenceBundleId,
  type EvidenceReviewBundle,
  type EvidenceVerdict,
} from '@farmslot/protocol';

const MARKS: Record<EvidenceVerdict, string> = {
  proven: '✅',
  failed: '❌',
  missing: '⚠️',
  'scope-review': '⚠️',
  untestable: '➖',
};

const label = (verdict: EvidenceVerdict) => verdict.replace('-', ' ');

/** "2 proven, 1 failed", in a fixed order and without the zeros. */
const tally = (entries: readonly { verdict: EvidenceVerdict }[], none: string) =>
  EVIDENCE_VERDICTS.flatMap((verdict) => {
    const count = entries.filter((entry) => entry.verdict === verdict).length;
    return count ? [`${count} ${label(verdict)}`] : [];
  }).join(', ') || none;

/** Bundle text as plain words in one table cell: no markup, mention, issue link or new row. */
const cell = (value: string) =>
  value
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/[\\`*_[\]|~]/gu, '\\$&')
    // A zero-width space breaks what GitHub turns into a mention or an issue link. In a URL it has
    // to come before `://` or the dot: GitHub still links a host that starts with one.
    .replace(/[@#](?=\S)/gu, '$&\u200b')
    .replace(/:\/\/|(?<=\bwww)\./giu, '\u200b$&');

/** `runPassed` is apart from the criteria: a run can prove each one and still fail a later step. */
export function renderEvidencePrMarkdown(bundle: EvidenceReviewBundle, runPassed: boolean): string {
  const id = evidenceBundleId(bundle);
  const rows = bundle.criteria.map(
    ({ id: criterion, text, verdict, cases }) =>
      `| ${cell(criterion)} | ${cell(text)} | ${MARKS[verdict]} ${label(verdict)} | ${tally(cases, 'none')} |`,
  );
  return [
    '## Evidence review',
    '',
    `**${tally(bundle.criteria, 'no criteria')}** at \`${bundle.repo.headSha.slice(0, 12)}\``,
    ...(runPassed ? [] : ['', '❌ The recipe run failed.']),
    ...(rows.length
      ? ['', '| AC | Criterion | Verdict | Cases |', '| --- | --- | --- | --- |', ...rows]
      : []),
    '',
    `Evidence page: \`bundles/${id.replace('sha256:', '')}/index.html\` in the evidence folder. It opens in any browser.`,
    '',
  ].join('\n');
}
