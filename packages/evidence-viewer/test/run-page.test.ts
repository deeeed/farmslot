import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import type { RunEvidenceVideoStep, RunEvidenceView } from '@farmslot/adapter-sdk/evidence';

import { escapeHtml, renderRunEvidencePage } from '../src/index.js';

const VIDEO = 'videos/run.mp4';

const step = (traceIndex: number, startMs: number, more: Partial<RunEvidenceVideoStep> = {}) => ({
  traceIndex,
  nodeId: `node-${traceIndex}`,
  intent: `Step ${traceIndex}.`,
  ok: true,
  seekMs: startMs,
  startMs,
  ...more,
});

function render(videos: RunEvidenceView['videos']): string {
  return renderRunEvidencePage(
    {
      version: 1,
      run: { id: 'run-1', status: 'pass' },
      summary: {
        ...{ proven: 0, weak: 0, failed: 0, 'awaiting-review': 0 },
        ...{ missing: 0, untestable: 0, unrecorded: 0, total: 0 },
      },
      criteria: [],
      steps: [],
      stepGroups: [],
      videos,
      errors: [],
      warnings: [],
    },
    {
      context: {
        fileUrl: (file) => `/files/${file}`,
        runUrl: (id) => `/runs/${id}/`,
        escape: escapeHtml,
        formatMs: (ms) => `${ms}ms`,
        seekAttributes: () => '',
        history: [],
      },
    },
  );
}

const MEASURED = { path: VIDEO, measured: true, durationMs: 4_000 };

test('a measured recording has one bookmark per step it shows, in playback order', () => {
  const html = render([
    {
      ...MEASURED,
      steps: [
        step(2, 0, { seekMs: 1_000 }),
        step(1, 3_000, { ok: false, intent: 'Total is <b>"5"</b>.' }),
      ],
    },
  ]);
  const marks = [...html.matchAll(/<button [^>]*class="step-mark[^>]*>/gu)].map(([tag]) => tag);
  assert.deepEqual(
    marks.map((tag) => /data-trace-index="(\d+)".*--at:([\d.]+)"/u.exec(tag)?.slice(1)),
    [
      ['2', '0.25'],
      ['1', '0.75'],
    ],
  );
  assert.match(marks[0]!, /title="Step 2. · 1000ms · passed"/u);
  assert.match(marks[1]!, /class="step-mark failed"/u);
  assert.match(marks[1]!, /data-intent="Total is &lt;b&gt;&quot;5&quot;&lt;\/b&gt;\."/u);
  for (const part of ['scrub', 'previous', 'next', 'subtitles', 'subtitle', 'picker'])
    assert.match(html, new RegExp(`data-player="${part}"`, 'u'));
});

test('a recording without recorded steps keeps the plain player', () => {
  for (const [video, caption] of [
    [MEASURED, false],
    [{ path: VIDEO, measured: false }, true],
  ] as const) {
    const html = render([video]);
    assert.match(html, /<video controls [^>]*src="\/files\/videos\/run\.mp4"/u);
    assert.doesNotMatch(html, /data-player="/u);
    assert.equal(html.includes('No measured timeline'), caption);
  }
});

test('the page scripts parse and run on a page without a recording', () => {
  const scripts = [...render([]).matchAll(/<script>(.*?)<\/script>/gsu)].map(([, body]) => body);
  assert.equal(scripts.length, 2);
  const document = {
    addEventListener() {},
    querySelectorAll: () => [],
    documentElement: { dataset: {} },
    body: { dataset: {} },
  };
  for (const body of scripts)
    runInNewContext(body!, { document, location: { hash: '' }, addEventListener() {} });
});
