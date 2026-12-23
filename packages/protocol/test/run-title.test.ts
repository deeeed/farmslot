import assert from 'node:assert/strict';
import test from 'node:test';

import { evalTitleText, runDisplayTitle, taskTitleText } from '../src/runs/run-title.js';

const htmlReport =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>EchoBridge Android native QA</title><style>body{font:16px system-ui}</style></head><body><h1>EchoBridge Android native QA</h1><p>PASS for all three admitted native cases.</p></body></html>';
const markdownReport =
  '# PR #112 native dispatch proof\n\nFull report content stays in the artifact.';

test('family report titles extract HTML title and Markdown heading', () => {
  assert.equal(taskTitleText(htmlReport), 'EchoBridge Android native QA');
  assert.equal(taskTitleText(markdownReport), 'PR #112 native dispatch proof');
  assert.equal(runDisplayTitle({ summary: htmlReport }).title, 'EchoBridge Android native QA');
  assert.equal(runDisplayTitle({ summary: markdownReport }).title, 'PR #112 native dispatch proof');
});

test('HTML uses title before h1, then h1 text when title is absent', () => {
  assert.equal(taskTitleText('<h1>Body heading</h1><title>Page title</title>'), 'Page title');
  assert.equal(
    taskTitleText('<!doctype html><h1> QA <b>report</b> &amp; results </h1>'),
    'QA report & results',
  );
});

test('plain tasks use their first line and normalized whitespace', () => {
  assert.equal(taskTitleText('  Fix   selection\nDetailed instructions\n'), 'Fix selection');
  assert.equal(taskTitleText('Intro\n## Validate published head on iOS\nDetails'), 'Intro');
});

test('bounded cards retain the full normalized title for hover', () => {
  const full = 'A long task title '.repeat(15).trim();
  const run = { summary: `# ${full}\nTask description` };
  assert.equal(runDisplayTitle(run).title.length, 120);
  assert.ok(runDisplayTitle(run).title.endsWith('…'));
  assert.equal(runDisplayTitle(run, Infinity).title, full);
});

test('later acceptance headings and code comments never replace a free-text first-line title', () => {
  assert.equal(
    taskTitleText('Make the run list sortable\n\n## Acceptance Criteria\n- Sort by date'),
    'Make the run list sortable',
  );
  assert.equal(taskTitleText('Deploy node\n```\n# build\nyarn build\n```'), 'Deploy node');
  assert.equal(taskTitleText('Fix header\n```html\n<h1>Welcome</h1>\n```'), 'Fix header');
});

test('shared display retains each client title source priority', () => {
  const run = {
    summary: 'Generated run summary',
    ticketData: { title: 'Fetched issue title' },
    ticketOrPr: 'TAT-78001',
  };
  assert.equal(runDisplayTitle(run).title, 'Fetched issue title');
  assert.equal(runDisplayTitle(run, 120, 'summary').title, 'Generated run summary');
});

test('eval titles drop the heading marker, Task label and inline backticks', () => {
  assert.equal(
    evalTitleText('# Task: Keep `PerpsMarket` rows sorted\n\nDetails'),
    'Keep PerpsMarket rows sorted',
  );
  assert.equal(evalTitleText('Task: Fix `a`'), 'Fix a');
  assert.equal(evalTitleText('Fix the Task: label'), 'Fix the Task: label');
  assert.equal(evalTitleText('# Task: Fix `<Button>` rendering ##'), 'Fix <Button> rendering');
  const hashTitle = evalTitleText('# Task: Support filenames ending in `#`');
  assert.equal(hashTitle, 'Support filenames ending in #');
  assert.equal(evalTitleText(hashTitle), hashTitle, 'displaying a stored title keeps its text');
  for (const untitled of ['', '#\n\nDetails', '# \n\nDetails', '# Task:\n\nDetails'])
    assert.equal(evalTitleText(untitled), '');
  assert.equal(evalTitleText(`Task: ${'a'.repeat(120)}`), 'a'.repeat(120));
});

test('stored synthetic replay summaries give way to the task title', () => {
  const ticketData = { title: 'Task: Keep `PerpsMarket` rows sorted' };
  for (const flow of ['Dev', 'Bugfix', 'QA', 'Review', 'PR Complete', 'Update Branch']) {
    const summary = `${flow} eval replay 0123abcd for experiment-1`;
    const run = { summary, ticketData, ticketOrPr: 'EVAL-0123456789AB' };
    assert.equal(runDisplayTitle(run, 120, 'summary').title, 'Keep PerpsMarket rows sorted');
    assert.equal(runDisplayTitle({ summary }, 120, 'summary').title, summary);
  }
  const authored = 'Dev eval replay needs a better title';
  assert.equal(
    runDisplayTitle({ summary: authored, ticketData }, 120, 'summary').title,
    authored,
    'only the generated form is replaced',
  );
});

test('stored bug-fix eval summaries read like dev ones, and other runs keep their text', () => {
  const summary = 'Task: Keep `PerpsMarket` rows sorted';
  const title = (ticketOrPr: string) =>
    runDisplayTitle({ summary, ticketOrPr }, 120, 'summary').title;
  assert.equal(title('EVAL-0123456789AB'), 'Keep PerpsMarket rows sorted');
  assert.equal(title('TAT-78001'), summary);
  assert.equal(title('EVAL-123'), summary, 'a tracker project may use the EVAL key');
});
