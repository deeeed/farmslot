// The compare workbench as inert HTML: the tabs that need no script, and the whole exported report.
import {
  EVAL_BENCH_TABS,
  type EvalBenchPatch,
  type EvalBenchTab,
  evalCompareBaseline,
  type EvalCompareFinding,
  type EvalComparePatchDiff,
  evalCompareScope,
  evalCompareScorecard,
  type EvalCompareSubject,
  type EvalCompareWorkbench,
  type EvalScoreCell,
} from '@farmslot/protocol';

import {
  COLORED_PATCH_CSS,
  escapeHtml as escape,
  renderColoredPatch,
} from './eval-comparison-diff-html.js';

export const EVAL_COMPARISON_TABS = EVAL_BENCH_TABS;
export type EvalComparisonTab = EvalBenchTab;

const section = (title: string, body: string) =>
  `<section><h3>${escape(title)}</h3>${body}</section>`;

const list = (values: readonly string[], empty: string) =>
  values.length
    ? `<ul>${values.map((value) => `<li>${escape(value)}</li>`).join('')}</ul>`
    : `<p>${escape(empty)}</p>`;

const heading = ({ label, arm }: EvalCompareSubject) =>
  `<h4>${escape(label)}${arm ? ` <small>${escape(arm)}</small>` : ''}</h4>`;

const table = (heads: readonly string[], rows: readonly string[][]) =>
  `<div class="table-scroll"><table><thead><tr>${heads.map((head) => `<th scope="col">${escape(head)}</th>`).join('')}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

/** One article per output, side by side while there is room. */
const columns = (
  subjects: readonly EvalCompareSubject[],
  body: (subject: EvalCompareSubject) => string,
) =>
  `<div class="columns">${subjects.map((subject) => `<article data-trial="${escape(subject.id)}">${heading(subject)}${body(subject)}</article>`).join('')}</div>`;

const trialsOf = ({ subjects }: EvalCompareWorkbench) =>
  subjects.filter(({ kind }) => kind !== 'original');

function scoreCell({ text, delta, tone }: EvalScoreCell): string {
  const words = tone === 'better' ? 'better than' : tone === 'worse' ? 'worse than' : 'against';
  return `${escape(text)}${
    delta
      ? ` <span class="delta${tone ? ` ${tone}` : ''}" data-testid="eval-score-delta" title="${words} the baseline">${escape(delta)}</span>`
      : ''
  }`;
}

function scorecard(data: EvalCompareWorkbench): string {
  const base = evalCompareBaseline(data);
  const heads = data.subjects
    .map(
      (subject) =>
        `<th scope="col" data-trial="${escape(subject.id)}">${escape(subject.label)}${subject.id === base.id ? ' <span class="baseline">Baseline</span>' : ''}<br /><small>${escape(subject.arm)}${subject.kind === 'original' ? '' : `<br />${escape(subject.id)}`}</small></th>`,
    )
    .join('');
  const groups = evalCompareScorecard(data)
    .map(
      ({ title, rows }) =>
        `<tbody><tr class="group"><th scope="rowgroup" class="measure">${escape(title)}</th><td colspan="${data.subjects.length}"></td></tr>${rows
          .map(
            ({ key, label, cells }) =>
              `<tr data-measure="${escape(key)}"><th scope="row" class="measure">${escape(label)}</th>${cells.map((cell) => `<td>${scoreCell(cell)}</td>`).join('')}</tr>`,
          )
          .join('')}</tbody>`,
    )
    .join('');
  const costNotes = [
    ...new Set(data.subjects.flatMap(({ costNote }) => (costNote ? [costNote] : []))),
  ];
  return section(
    'Scorecard',
    `<div class="table-scroll" tabindex="0" role="region" aria-label="Scorecard"><table class="score" data-testid="eval-scorecard"><thead><tr><th scope="col" class="measure">Measure</th>${heads}</tr></thead>${groups}</table></div>
<p>Differences are from ${escape(base.label)}. They are coloured only between trials that finished. Metered cost is what a provider reports it charged; API-equivalent value is the same work at list prices, whoever paid. Token counters keep each provider's meaning, so cache and reasoning may overlap other counters. Tool errors are shown only when a record counts them.</p>${costNotes.map((note) => `<p>${escape(note)}</p>`).join('')}`,
  );
}

function patchBody(patch: EvalBenchPatch, file: string): string {
  if (patch.text === null) return `<p>${escape(patch.missingReason)}</p>`;
  const text = file ? patch.files.find(({ path }) => path === file)?.text : patch.text;
  if (text === undefined) return '<p>This output does not change the selected file.</p>';
  return text.trim() ? renderColoredPatch(text) : '<p>This output changes nothing.</p>';
}

/** The difference between two outputs: what one patch does that the other does not. */
export function renderPatchDiff(
  data: EvalCompareWorkbench,
  diff: EvalComparePatchDiff,
  file: string,
  /** Files the operator hides while no single one is picked. */
  hides: (path: string) => boolean = () => false,
): string {
  const name = (id: string) => data.subjects.find((subject) => subject.id === id)?.label ?? id;
  const selected = file ? diff.files.find(({ path }) => path === file) : undefined;
  const visible = file ? [] : diff.files.filter(({ path }) => !hides(path));
  const partial = !file && visible.length < diff.files.length;
  const text = file
    ? (selected?.diffOfDiffs ?? null)
    : partial
      ? visible.map(({ diffOfDiffs }) => diffOfDiffs ?? '').join('') || null
      : diff.text;
  const own = file ? selected?.note : partial ? visible.find(({ note }) => note)?.note : null;
  const note = `${own ?? diff.note}${partial ? ' Test files are hidden.' : ''}`;
  return section(
    `${name(diff.afterId)}: diff-of-diffs vs ${name(diff.beforeId)}${file ? ` · ${file}` : ''}`,
    `<p>${escape(note)}</p>${text === null ? '' : renderColoredPatch(text)}`,
  );
}

function patches(data: EvalCompareWorkbench, file: string): string {
  return (
    section(
      'Retained patches',
      columns(
        data.subjects,
        ({ patch, patchNote }) =>
          `${patchNote ? `<p>${escape(patchNote)}</p>` : ''}${patchBody(patch, file)}`,
      ),
    ) + data.patchDiffs.map((diff) => renderPatchDiff(data, diff, file)).join('')
  );
}

function files(data: EvalCompareWorkbench): string {
  return section(
    'Files touched',
    columns(data.subjects, ({ patch }) =>
      patch.missingReason
        ? `<p>${escape(patch.missingReason)}</p>`
        : table(
            ['File', 'Kind', 'Added', 'Removed'],
            patch.files.map(({ path, kind, additions, deletions }) => [
              escape(path),
              escape(kind),
              `<span class="added">+${additions}</span>`,
              `<span class="removed">−${deletions}</span>`,
            ]),
          ),
    ),
  );
}

function stepList(steps: EvalCompareSubject['criteria'][number]['steps']): string {
  if (!steps.length) return '';
  const passed = steps.filter((step) => step.passed).length;
  return `<details><summary>${passed}/${steps.length} recipe steps passed</summary><ol>${steps.map((step) => `<li>${step.passed ? 'Passed' : 'Failed'}: ${escape(step.label)}</li>`).join('')}</ol></details>`;
}

/** One card per acceptance criterion: its proof, how it was proven and the steps that did it. */
export function renderProofCards({ criteria, criteriaNote, archive }: EvalCompareSubject): string {
  const claim = archive
    ? `<p>Judge claim: ${escape(archive.acClaim ?? 'Not assessed')}. It is not a proof of each criterion.</p>`
    : '';
  if (!criteria.length)
    return `${claim}<p>${escape(criteriaNote ?? 'No acceptance criteria recorded.')}</p>`;
  return `${claim}<div class="proofs">${criteria
    .map(
      ({ id, text, proof, verdict, proofMode, timing, evidence, steps }) =>
        `<div class="proof ${proof}" data-testid="eval-proof-card" data-proof="${proof}"><div><strong>${escape(id)}</strong> <span class="pill ${proof}">${proof}</span>${verdict && verdict !== proof ? ` <small>recorded as ${escape(verdict)}</small>` : ''}</div><p class="claim">${escape(text)}</p><small>${escape(proofMode ? `${proofMode} proof` : 'Proof mode not recorded')} · ${escape(timing ?? 'timing not recorded')}</small>${stepList(steps)}${evidence.length ? `<details><summary>${evidence.length} evidence file${evidence.length === 1 ? '' : 's'}</summary>${list(evidence, '')}</details>` : ''}</div>`,
    )
    .join('')}</div>`;
}

const mediaText = ({ media, kind }: EvalCompareSubject) =>
  media.length
    ? `<h5>Screenshots and videos</h5>${list(
        media.map(({ kind: type, label, path }) => `${type}: ${label} (${path})`),
        '',
      )}`
    : `<p>${kind === 'archive' ? 'Screenshots and videos: Not captured in archive.' : 'No screenshots or videos recorded.'}</p>`;

function evidence(data: EvalCompareWorkbench): string {
  return section(
    'Acceptance evidence',
    `<p>A judge's AC count is a claim. A generic ledger criterion does not prove each task AC. Verdicts below are retained assertions, not a new assessment.</p>${columns(
      trialsOf(data),
      (subject) => `${mediaText(subject)}${renderProofCards(subject)}`,
    )}`,
  );
}

const shared = ({ sharedWithOriginal }: EvalCompareFinding) =>
  sharedWithOriginal === null ? '' : ` · ${sharedWithOriginal ? 'also in' : 'not in'} the original`;

/** What each review of a trial found, the first output's review first. */
export function renderReviews({ reviews }: EvalCompareSubject): string {
  if (!reviews.length) return '<p>No findings recorded.</p>';
  return reviews
    .map(
      ({ label, verdict, findings }) =>
        `<h5>${escape(label)}: ${escape(verdict)}</h5>${
          findings.length
            ? `<ul class="findings">${findings.map((finding) => `<li><strong>${escape(finding.severity)}</strong>${finding.cause ? ` <small>${escape(finding.cause)}</small>` : ''} ${escape(finding.text)}<br /><small>${escape(finding.evidence ?? 'No evidence recorded')}${shared(finding)}</small></li>`).join('')}</ul>`
            : '<p>No open findings.</p>'
        }`,
    )
    .join('');
}

function judgment({ archive }: EvalCompareSubject): string {
  if (!archive) return '';
  const parts = [
    ['Gaps vs pre-review original', archive.originalGaps],
    ['Ahead of original', archive.aheadOfOriginal],
    ['Gaps vs merged', archive.mergedGaps],
    ['What review fixed in the original', archive.fixedByOriginalReview],
  ] as const;
  return `<details><summary>Judgment context vs original and merged</summary>${parts.map(([title, values]) => `<h5>${title}</h5>${list(values, 'Not recorded')}`).join('')}</details>`;
}

function findings(data: EvalCompareWorkbench): string {
  return section(
    'Judge findings',
    columns(trialsOf(data), (subject) => `${judgment(subject)}${renderReviews(subject)}`),
  );
}

function process({ archive }: EvalCompareSubject): string {
  if (!archive) return '';
  const { redFirst } = archive;
  const tests =
    redFirst?.tests == null
      ? 'Not recorded'
      : redFirst.tests
        ? 'Red first reported'
        : 'Not red first';
  const recipe =
    redFirst?.recipe == null
      ? 'Not recorded'
      : redFirst.recipe
        ? 'Red baseline reported'
        : 'No valid red baseline reported';
  return `<p>Gate: ${escape(archive.gate ?? 'Not captured')}</p><h5>Baseline proof</h5><p>Tests: ${tests}; recipe: ${recipe}</p><p>${escape(redFirst?.how ?? 'Not recorded')}</p><h5>Retained drift notes</h5>${list(archive.driftNotes, 'No drift notes recorded.')}`;
}

function drift(data: EvalCompareWorkbench): string {
  // An archived trial's scope is the original's; live trials have only each other.
  const base = data.kind === 'archive' ? data.subjects[0] : evalCompareBaseline(data);
  const scope = (subject: EvalCompareSubject) => {
    const found = evalCompareScope(base, subject);
    if (!found) return '<p>Scope comparison unavailable without both retained patches.</p>';
    return `<h5>Files outside the scope of ${escape(base.label)}</h5>${list(found.extra, 'No extra files in retained patches.')}<h5>Its files absent from this output</h5>${list(found.missing, 'No missing files in retained patches.')}`;
  };
  return section(
    'Scope, process and gate behavior',
    `<p>File differences are scope signals, not automatic failures. Invented links and process deviations remain the judge's findings with their cited evidence.</p>${columns(
      data.subjects.filter(({ id }) => id !== base.id),
      (subject) => `${scope(subject)}${process(subject)}`,
    )}`,
  );
}

function identity(data: EvalCompareWorkbench): string {
  const { archive } = data;
  const original = archive?.original;
  return `<details><summary>Snapshot identity</summary><p>Captured ${escape(data.capturedAt)}${data.dataset ? `<br />Dataset ${escape(data.dataset)}` : ''}</p>${
    original
      ? `<p>Original run ${escape(original.runId)} (${escape(original.scope)})<br />${escape(original.startedAt)} to ${escape(original.completedAt)}<br />Source SHA-256 ${escape(original.sourceSha256)}</p>`
      : ''
  }${data.subjects
    .map(
      ({ id, patch, baseSha, archive: detail }) =>
        `<p>${escape(id)}${detail ? `<br />Record SHA-256 ${escape(detail.trial.sourceSha256)}` : ''}<br />Patch SHA-256 ${escape(patch.sha256 ?? 'Unavailable')}<br />Base ${escape(baseSha ?? 'Unavailable')}</p>`,
    )
    .join('')}</details>`;
}

const header = (data: EvalCompareWorkbench) =>
  `<header><h2>${escape(data.title)} · Compare outputs</h2><p>${
    data.kind === 'archive'
      ? 'Vs pre-review original is the main score. Vs merged and mergeability are separate assessments.'
      : 'Live trials of one case on this gateway.'
  }${data.repo ? ` ${escape(data.repo)}` : ''}</p></header>`;

export function renderEvalComparisonBody(
  data: EvalCompareWorkbench,
  tab: EvalComparisonTab | 'all' = 'all',
  file = '',
): string {
  const sections: Record<EvalComparisonTab, () => string> = {
    scorecard: () => scorecard(data),
    patches: () => patches(data, file),
    evidence: () => evidence(data),
    files: () => files(data),
    findings: () => findings(data),
    drift: () => drift(data),
  };
  const body =
    tab === 'all'
      ? header(data) + EVAL_COMPARISON_TABS.map((name) => sections[name]()).join('')
      : sections[tab]();
  return `<div class="comparison-content">${body}${tab === 'all' || tab === 'scorecard' ? identity(data) : ''}</div>`;
}

export const EVAL_COMPARISON_CSS = `
.comparison-content{color:#e0e0e8;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;min-width:0;overflow-wrap:anywhere}
.comparison-content section,.comparison-content header{margin:0 0 14px;padding:14px;background:#12121a;border:1px solid #303046;border-radius:6px;min-width:0}
.comparison-content h2,.comparison-content h3,.comparison-content h4{color:#e0e0e8;margin:0 0 10px}.comparison-content h5{margin:12px 0 4px;color:#c7c7ff}
.comparison-content p,.comparison-content small{color:#a9a9bd}.comparison-content .table-scroll{overflow-x:auto}
.comparison-content table{border-collapse:separate;border-spacing:0;width:100%}.comparison-content th,.comparison-content td{padding:7px 10px;text-align:left;vertical-align:top;border-bottom:1px solid #303046}
.comparison-content .score th,.comparison-content .score td{min-width:150px}
.comparison-content .score .measure{position:sticky;left:0;z-index:1;min-width:170px;max-width:220px;background:#202036;color:#c7c7ff}
.comparison-content .group .measure,.comparison-content .group td{background:#1a1a2c;color:#fff}
.comparison-content .delta{display:inline-block;margin-left:6px;padding:0 6px;border:1px solid #555570;border-radius:9px;color:#c9c9d8;font-size:11px;white-space:nowrap}
.comparison-content .delta.better,.comparison-content .pill.proven{border-color:#2f8f52;background:#12301d;color:#b4f1c6}
.comparison-content .delta.worse,.comparison-content .pill.missing{border-color:#b0434f;background:#3a171c;color:#ffc9ce}
.comparison-content .added{color:#8fe3a8}.comparison-content .removed{color:#ffb0b7}
.comparison-content .pill,.comparison-content .baseline{padding:0 6px;border:1px solid #8a8aff;border-radius:9px;font-size:11px;font-weight:400}
.comparison-content .pill.partial{border-color:#a07c2c;background:#33290f;color:#ffe0a0}
.comparison-content .proofs{display:grid;gap:8px}.comparison-content .proof{padding:10px;border:1px solid #303046;border-left:3px solid #b0434f;border-radius:4px;min-width:0}
.comparison-content .proof.proven{border-left-color:#2f8f52}.comparison-content .proof.partial{border-left-color:#a07c2c}.comparison-content .claim{margin:4px 0;color:#e0e0e8}
.comparison-content ul,.comparison-content ol{margin:6px 0;padding-left:20px}
.comparison-content article{min-width:0}
.comparison-content .columns{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:12px}
.comparison-content details{padding:8px 10px;border:1px solid #303046;border-radius:4px;margin-top:8px}.comparison-content summary{cursor:pointer}
.comparison-content :focus-visible{outline:2px solid #a5a8ff;outline-offset:1px}
@media(max-width:600px){.comparison-content section,.comparison-content header{padding:10px}.comparison-content .score th,.comparison-content .score td{min-width:120px}.comparison-content .score .measure{min-width:110px;max-width:130px}}
${COLORED_PATCH_CSS}`;

export function exportEvalComparisonHtml(data: EvalCompareWorkbench): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escape(data.title)} comparison</title><style>body{margin:0;padding:20px;background:#0a0a0f}${EVAL_COMPARISON_CSS}</style></head><body>${renderEvalComparisonBody(data)}</body></html>`;
}
