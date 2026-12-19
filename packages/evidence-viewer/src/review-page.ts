// The published evidence review page (ADR-082): one static document per bundle, with no
// script, no form and no address beyond its own blobs. Every view is CSS over the bundle.
import { formatEvidenceReviewVideoTime } from '@farmslot/adapter-sdk/evidence';
import {
  assertEvidenceReviewBundle,
  type EvidenceBlobRef,
  evidenceBundleBlobs,
  evidenceBundleId,
  type EvidenceCase,
  type EvidenceCriterion,
  type EvidenceReviewBundle,
  type EvidenceVerdict,
} from '@farmslot/protocol';

import { escapeHtml as e } from './escape.js';
import { REVIEW_PAGE_STYLES } from './review-styles.js';

export interface EvidenceReviewPageOptions {
  /** Where the page finds a blob: relative to itself in a published folder. */
  blobUrl(ref: EvidenceBlobRef): string;
}

const TONES: Record<EvidenceVerdict, string> = {
  proven: 'ok',
  failed: 'bad',
  missing: 'warn',
  'scope-review': 'warn',
  untestable: 'muted',
};
const VERDICTS: readonly EvidenceVerdict[] = [
  'proven',
  'failed',
  'missing',
  'scope-review',
  'untestable',
];

const label = (verdict: EvidenceVerdict) => verdict.replace('-', ' ');
const badge = (text: string, tone: string) => `<span class="badge ${tone}">${e(text)}</span>`;
const time = (ms: number) => e(formatEvidenceReviewVideoTime(ms / 1000));
const short = (value: string) => value.replace(/^(sha256:)?(.{12}).*$/u, '$1$2');
const size = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** "2 proven, 1 failed", in a fixed order and without the zeros. */
function tally(entries: readonly { verdict: EvidenceVerdict }[]): string[] {
  return VERDICTS.flatMap((verdict) => {
    const count = entries.filter((entry) => entry.verdict === verdict).length;
    return count ? [`${count} ${label(verdict)}`] : [];
  });
}

function stills(refs: readonly EvidenceBlobRef[], name: string, page: EvidenceReviewPageOptions) {
  if (!refs.length) return '';
  return `<div class="stills">${refs
    .map(
      (ref, index) =>
        `<details class="still"><summary><img src="${e(page.blobUrl(ref))}" alt="${e(`${name}, still ${index + 1}`)}" loading="lazy"></summary></details>`,
    )
    .join('')}</div>`;
}

function caseBody(entry: EvidenceCase, page: EvidenceReviewPageOptions): string {
  const poster = entry.stills[0] ? ` poster="${e(page.blobUrl(entry.stills[0]))}"` : '';
  const clip = entry.clip
    ? `<video controls playsinline preload="none"${poster} src="${e(page.blobUrl(entry.clip.video))}"></video>`
    : '';
  const media = clip + stills(entry.stills, entry.label, page);
  const expectations = entry.expectations
    .map(
      (item) =>
        `<li>${badge(item.ok ? 'pass' : 'fail', item.ok ? 'ok' : 'bad')}<div>${e(item.text)}<div class="trace">step #${item.traceIndex}</div></div></li>`,
    )
    .join('');
  return `<div class="case-body${media ? '' : ' text-only'}">${media ? `<div>${media}</div>` : ''}<div><p class="label">Checked steps</p>${
    expectations
      ? `<ul class="exp">${expectations}</ul>`
      : '<p class="note">No step of this run counts as its check.</p>'
  }${entry.note ? `<p class="why">${e(entry.note)}</p>` : ''}</div></div>`;
}

function criterionCard(criterion: EvidenceCriterion, page: EvidenceReviewPageOptions): string {
  const cases = criterion.cases.map((entry, index) => {
    // Open what needs a decision; a proven criterion opens its first case.
    const open = entry.verdict !== 'proven' || (index === 0 && criterion.verdict === 'proven');
    const media = entry.clip
      ? `clip ${time(entry.clip.startMs)} to ${time(entry.clip.endMs)}`
      : `${entry.stills.length} ${entry.stills.length === 1 ? 'still' : 'stills'}`;
    return `<details class="case"${open ? ' open' : ''}><summary>${badge(label(entry.verdict), TONES[entry.verdict])} <span class="case-label">${e(entry.label)}</span> <span class="note">${media}</span></summary>${caseBody(entry, page)}</details>`;
  });
  return `<article class="card ac ${TONES[criterion.verdict]}"><div class="ac-head"><h2>${e(criterion.id)}</h2><div><div class="ac-text">${e(criterion.text)}</div><div class="note">${criterion.registration === 'derived' ? 'derived from the ask' : 'registered'}</div></div><div class="ac-right">${badge(label(criterion.verdict).toUpperCase(), TONES[criterion.verdict])}<span class="note">${e(tally(criterion.cases).join(', ') || 'no cases')}</span></div></div>${cases.join('')}</article>`;
}

function evidencePanel(bundle: EvidenceReviewBundle, page: EvidenceReviewPageOptions): string {
  const source = bundle.task.source
    ? `<p class="note">From ${bundle.task.source.kind} ${e(bundle.task.source.ref)}</p>`
    : '';
  const cards = bundle.criteria.map((criterion) => criterionCard(criterion, page)).join('');
  return `<div class="card ask"><p class="label">Initial ask</p><p>${e(bundle.task.initialAsk)}</p>${source}</div>${cards || '<p class="note">This run declares no criteria.</p>'}<p class="note">One failed case fails its criterion. Case counts stay beside the verdict.</p>`;
}

function storyPanel(bundle: EvidenceReviewBundle, page: EvidenceReviewPageOptions): string {
  if (!bundle.story.length) return '<p class="note">This run recorded no steps.</p>';
  const rows = bundle.story.map((step) => {
    const intent = step.intent || step.nodeId;
    return `<li><span class="at">${step.atMs === null ? '' : time(step.atMs)}</span><span>${badge(step.ok ? 'pass' : 'fail', step.ok ? 'ok' : 'bad')}</span><div class="body"><div class="intent">${e(intent)}</div>${stills(step.stills, intent, page)}</div><span class="proves">${e(step.proves.join(' '))}</span></li>`;
  });
  return `<p class="note">Every executed step in run order. Times count from the run's start.</p><ol class="story">${rows.join('')}</ol>`;
}

function evalPanel(bundle: EvidenceReviewBundle, id: string): string {
  return `<p class="label">bundle.json</p><p class="note">The data behind this page, indented for reading. The stored bytes hash to <code>${e(id)}</code>.</p><pre tabindex="0">${e(JSON.stringify(bundle, null, 2))}</pre>`;
}

/** One GIF, from the first failed case that has one. */
function previewGif(bundle: EvidenceReviewBundle): EvidenceBlobRef | undefined {
  const cases = bundle.criteria
    .flatMap((criterion) => criterion.cases)
    .filter((entry) => entry.clip?.gifPreview);
  return (cases.find((entry) => entry.verdict === 'failed') ?? cases[0])?.clip?.gifPreview;
}

function commentPanel(bundle: EvidenceReviewBundle, page: EvidenceReviewPageOptions): string {
  const rows = bundle.criteria.map(
    (criterion) =>
      `<tr><td>${e(criterion.id)}</td><td>${e(criterion.text)}</td><td>${label(criterion.verdict)}</td><td>${criterion.counts.proven}/${criterion.cases.length}</td></tr>`,
  );
  const gif = previewGif(bundle);
  return `<p class="note">What the pull request comment shows.</p><div class="card"><p class="label">Evidence: ${e(tally(bundle.criteria).join(', ') || 'no criteria')}</p><div class="scroll"><table><thead><tr><th>AC</th><th>Criterion</th><th>Verdict</th><th>Cases</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>${gif ? `<img class="gif" src="${e(page.blobUrl(gif))}" alt="Clip preview" loading="lazy">` : ''}<label class="cta" for="tab-evidence">Open Evidence Review</label></div>`;
}

/** Refuses an invalid bundle, so a page never states a verdict its cases do not support. */
export function renderEvidenceReviewPage(
  bundle: EvidenceReviewBundle,
  page: EvidenceReviewPageOptions,
): string {
  assertEvidenceReviewBundle(bundle);
  const id = evidenceBundleId(bundle);
  const { repo, run, policy } = bundle;
  const cases = bundle.criteria.flatMap((criterion) => criterion.cases);
  const blobs = evidenceBundleBlobs(bundle);
  const title = `Evidence review: ${repo.name}${repo.prNumber ? ` #${repo.prNumber}` : ''}`;
  const score = VERDICTS.flatMap((verdict) => {
    const count = bundle.criteria.filter((criterion) => criterion.verdict === verdict).length;
    return count ? [badge(`${count} ${label(verdict)}`, TONES[verdict])] : [];
  });
  const media = blobs.reduce((sum, ref) => sum + ref.bytes, 0);
  const tabs = [
    ['evidence', 'Evidence by AC', evidencePanel(bundle, page)],
    ['story', 'Story timeline', storyPanel(bundle, page)],
    ['eval', 'Eval data', evalPanel(bundle, id)],
    ['comment', 'PR comment', commentPanel(bundle, page)],
  ] as const;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';img-src 'self' file: data:;media-src 'self' file: data:;style-src 'unsafe-inline';base-uri 'none';form-action 'none'">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">
<link rel="icon" href="data:,"><title>${e(title)}</title><style>${REVIEW_PAGE_STYLES}</style></head>
<body><header class="top"><div class="wrap"><div class="crumbs"><b>${e(repo.name)}</b>${repo.prNumber ? ` pull request #${repo.prNumber}` : ''} <span class="ro">read-only</span></div><h1>${e(run.recipe)}</h1><div class="meta"><span>base <code>${e(short(repo.baseSha))}</code></span><span>head <code>${e(short(repo.headSha))}</code></span><span>bundle <code>${e(short(id))}</code></span><span>run ended ${e(run.endedAt)}</span><span>tier ${policy.tier}</span></div><div class="scorebar">${score.join('')}${badge(`${cases.length} ${cases.length === 1 ? 'case' : 'cases'}, ${blobs.length} media files, ${size(media)}`, 'muted')}</div></div></header>
${tabs.map(([key], index) => `<input class="tab-input" type="radio" name="tab" id="tab-${key}"${index ? '' : ' checked'}>`).join('')}
<nav class="tabs" aria-label="Views"><div class="wrap">${tabs.map(([key, name]) => `<label for="tab-${key}">${name}</label>`).join('')}</div></nav>
<main class="wrap">${tabs.map(([key, name, body]) => `<section class="panel p-${key}" aria-label="${name}">${body}</section>`).join('\n')}</main>
<footer><div class="wrap">Produced by ${e(run.producer)} from run ${e(run.id)}. Text passed the ${e(bundle.redaction.scrubber)} scrubber, version ${bundle.redaction.version}; images are not scanned.</div></footer></body></html>
`;
}
