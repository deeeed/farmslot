import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

import { delimiterForPath, parseDelimitedText, renderTabularPreview } from './tabular-preview.js';

test('parseDelimitedText handles RFC-4180 CSV/TSV quoting, CRLF, numeric alignment, row caps, and malformed quotes', () => {
  assert.equal(delimiterForPath('metrics.csv'), ',');
  assert.equal(delimiterForPath('metrics.TSV'), '\t');

  const csv = [
    'day,merged,notes',
    '2026-01-01,12,"hello, ""world"""',
    '2026-01-02,42.5,"line1\nline2"',
  ].join('\r\n');
  const parsed = parseDelimitedText(csv, ',');
  assert.equal(parsed.malformed, undefined);
  assert.deepEqual(parsed.headers, ['day', 'merged', 'notes']);
  assert.deepEqual(parsed.rows, [
    ['2026-01-01', '12', 'hello, "world"'],
    ['2026-01-02', '42.5', 'line1\nline2'],
  ]);
  assert.deepEqual(parsed.numericColumns, [false, true, false]);

  const capped = parseDelimitedText('k,v\n1,a\n2,b\n3,c\n', ',', 2);
  assert.equal(capped.truncated, true);
  assert.equal(capped.totalRows, 3);
  assert.equal(capped.rows.length, 2);

  const malformed = parseDelimitedText('a,b\n"unterminated,2', ',');
  assert.ok(malformed.malformed);
});

test('renderTabularPreview renders sticky table, truncation notice, and malformed fallback', () => {
  const tableHtml = litText(
    renderTabularPreview({
      path: 'stats.csv',
      content: 'day,count\n2026-01-01,10\n2026-01-02,25\n2026-01-03,30\n',
      maxRows: 2,
      onSwitchRaw: () => undefined,
    }),
  );
  assert.match(tableHtml, /data-testid="workspace-csv-table"/);
  assert.match(tableHtml, /data-testid="workspace-csv-truncated"/);
  assert.match(tableHtml, /Showing first 2 of 3 rows/);
  assert.match(tableHtml, /class=num/);

  const fallbackHtml = litText(
    renderTabularPreview({
      path: 'bad.csv',
      content: 'a,b\n"oops,2',
      onSwitchRaw: () => undefined,
    }),
  );
  assert.match(fallbackHtml, /data-testid="workspace-csv-malformed"/);
  assert.match(fallbackHtml, /data-testid="workspace-csv-fallback-raw"/);
});
