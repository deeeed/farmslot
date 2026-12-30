import assert from 'node:assert/strict';
import test from 'node:test';

import { renderAcceptanceCriteria } from '../tasks/task-document.js';

import { fetchJiraIssue } from './jira.js';
import { sectionItems } from './section-items.js';
import {
  acceptanceCriteriaFromMarkdown,
  adfToInlineText,
  extractSection,
  ticketBodyToMarkdown,
  wikiToMarkdown,
} from './ticket-markdown.js';

// Synthetic ADF shaped like real Jira REST v3 descriptions (headings, ordered and
// bullet lists, code and link marks, tables). No real ticket content.
const text = (value: string, marks?: Array<Record<string, unknown>>) => ({
  type: 'text',
  text: value,
  ...(marks ? { marks } : {}),
});
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
const heading = (level: number, value: string) => ({
  type: 'heading',
  attrs: { level },
  content: [text(value)],
});
const item = (...content: unknown[]) => ({ type: 'listItem', content });
const ordered = (...items: unknown[]) => ({
  type: 'orderedList',
  attrs: { order: 1 },
  content: items,
});
const bullets = (...items: unknown[]) => ({ type: 'bulletList', content: items });
const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });

const bugTicket = doc(
  heading(2, 'Problem'),
  paragraph(text('The preview applies the discount twice.')),
  paragraph(text('Reported on the order form.')),
  heading(2, 'Cause'),
  bullets(
    item(
      paragraph(
        text('Core '),
        text('#123', [{ type: 'link', attrs: { href: 'https://example.test/pr/123' } }]),
        text(' changed '),
        text('feeRate()', [{ type: 'code' }]),
        text('.'),
      ),
    ),
  ),
  heading(2, 'Acceptance criteria'),
  ordered(
    item(
      paragraph(
        text('Preview equals the charged fee ('),
        text('rate × (1 − d)', [{ type: 'code' }]),
        text(').'),
      ),
    ),
    item(paragraph(text('A waiver keeps the preview equal to the charge.'))),
    item(
      paragraph(text('Points use the same fee.')),
      bullets(item(paragraph(text('including the estimate tooltip')))),
    ),
  ),
);

test('ADF keeps paragraphs, lists, marks and headings, nested under the host document', () => {
  const markdown = ticketBodyToMarkdown(bugTicket, { headingOffset: 2 });
  assert.equal(
    markdown,
    [
      '#### Problem',
      '',
      'The preview applies the discount twice.',
      '',
      'Reported on the order form.',
      '',
      '#### Cause',
      '',
      '- Core [#123](https://example.test/pr/123) changed `feeRate()`.',
      '',
      '#### Acceptance criteria',
      '',
      '1. Preview equals the charged fee (`rate × (1 − d)`).',
      '2. A waiver keeps the preview equal to the charge.',
      '3. Points use the same fee.',
      '   - including the estimate tooltip',
    ].join('\n'),
  );
});

test('the acceptance criteria are found by heading and split into one item per top-level entry', () => {
  const markdown = ticketBodyToMarkdown(bugTicket, { headingOffset: 2 });
  assert.deepEqual(sectionItems(extractSection(markdown, ['acceptance criteria'])), [
    'Preview equals the charged fee (`rate × (1 − d)`).',
    'A waiver keeps the preview equal to the charge.',
    'Points use the same fee.\n- including the estimate tooltip',
  ]);
});

test('a section ends at the next heading of the same or a higher level, keeping its subheadings', () => {
  const markdown = [
    '### Expected behavior',
    'First paragraph.',
    '#### Detail',
    'Nested detail.',
    '### Steps to reproduce',
    'Open the form.',
  ].join('\n');
  assert.equal(
    extractSection(markdown, ['expected behavior']),
    'First paragraph.\n#### Detail\nNested detail.',
  );
  assert.deepEqual(sectionItems(extractSection(markdown, ['steps to reproduce'])), [
    'Open the form.',
  ]);
});

test('headings match regardless of case, trailing colon, bold-only lines and plain labels', () => {
  assert.equal(extractSection('## ACCEPTANCE CRITERIA:\n- one', ['acceptance criteria']), '- one');
  assert.equal(
    extractSection('**Acceptance Criteria**\n1. one\n**Notes**\nx', ['acceptance criteria']),
    '1. one',
  );
  assert.equal(
    extractSection('Intro.\nAcceptance criteria:\n- one\n- two\nNotes:\nlater', [
      'acceptance criteria',
    ]),
    '- one\n- two',
  );
  assert.equal(extractSection('## Overview\nNo criteria here.', ['acceptance criteria']), '');
});

test('tables, code blocks, task lists and leading-space paragraphs render as Markdown', () => {
  const markdown = ticketBodyToMarkdown(
    doc(
      paragraph(text('    indented source text')),
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [paragraph(text('error'))] },
              { type: 'tableHeader', content: [paragraph(text('count'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [paragraph(text('a|b', [{ type: 'code' }]))] },
              { type: 'tableCell', content: [paragraph(text('12', [{ type: 'strong' }]))] },
            ],
          },
        ],
      },
      {
        type: 'codeBlock',
        attrs: { language: 'ts' },
        content: [text('const a = 1;\nconst b = 2;')],
      },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { state: 'DONE' }, content: [text('done thing')] },
          { type: 'taskItem', attrs: { state: 'TODO' }, content: [text('open thing')] },
        ],
      },
    ),
  );
  assert.equal(
    markdown,
    [
      'indented source text',
      '',
      '| error | count |',
      '| --- | --- |',
      '| `a\\|b` | **12** |',
      '',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
      '',
      '- (done) done thing',
      '- (todo) open thing',
    ].join('\n'),
  );
});

test('wiki markup becomes Markdown with the same sections', () => {
  const wiki = [
    'h2. Problem',
    'The fee uses {{applyFeeDiscount}} twice, see [the PR|https://example.test/pr/1].',
    '',
    'h2. Acceptance criteria',
    '# Preview equals the charge.',
    '# Waiver keeps it equal.',
    '## Including the tooltip.',
    '# Points match.',
    '',
    'h2. Notes',
    '{code:ts}',
    'const x = 1;',
    '{code}',
  ].join('\n');
  const markdown = wikiToMarkdown(wiki, { headingOffset: 2 });
  assert.equal(
    markdown,
    [
      '#### Problem',
      'The fee uses `applyFeeDiscount` twice, see [the PR](https://example.test/pr/1).',
      '',
      '#### Acceptance criteria',
      '1. Preview equals the charge.',
      '2. Waiver keeps it equal.',
      '   1. Including the tooltip.',
      '3. Points match.',
      '',
      '#### Notes',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n'),
  );
  assert.deepEqual(sectionItems(extractSection(markdown, ['acceptance criteria'])), [
    'Preview equals the charge.',
    'Waiver keeps it equal.\n1. Including the tooltip.',
    'Points match.',
  ]);
  assert.equal(ticketBodyToMarkdown(wiki), wikiToMarkdown(wiki));
});

test('Markdown checklist bodies (GitHub issues) give one criterion per checkbox item', () => {
  const body = '## Acceptance Criteria\n- [ ] First\n- [x] Second\n\n## Notes\nlater';
  assert.deepEqual(sectionItems(extractSection(body, ['acceptance criteria'])), [
    'First',
    'Second',
  ]);
});

test('comments become one readable line: block boundaries are spaces, not glued words', () => {
  assert.equal(
    adfToInlineText(
      doc(
        paragraph(text('Looks good.')),
        bullets(item(paragraph(text('one'))), item(paragraph(text('two')))),
      ),
    ),
    'Looks good. - one - two',
  );
});

test('fetchJiraIssue turns an ADF description into Markdown with its acceptance criteria and steps', async (t) => {
  const savedFetch = globalThis.fetch;
  const savedEnv = { email: process.env.JIRA_TEST_EMAIL, token: process.env.JIRA_TEST_TOKEN };
  t.after(() => {
    globalThis.fetch = savedFetch;
    process.env.JIRA_TEST_EMAIL = savedEnv.email;
    process.env.JIRA_TEST_TOKEN = savedEnv.token;
    if (savedEnv.email === undefined) delete process.env.JIRA_TEST_EMAIL;
    if (savedEnv.token === undefined) delete process.env.JIRA_TEST_TOKEN;
  });
  process.env.JIRA_TEST_EMAIL = 'bot@example.test';
  process.env.JIRA_TEST_TOKEN = 'token';
  const requested: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    requested.push(url);
    const body = url.includes('/comment')
      ? {
          comments: [
            {
              author: { displayName: 'Ana' },
              created: '2026-10-05T01:02:03Z',
              body: doc(paragraph(text('First.')), paragraph(text('Second.'))),
            },
          ],
        }
      : {
          key: 'ABC-1',
          fields: {
            summary: 'Fee preview doubles the discount',
            description: doc(
              heading(3, 'Expected behavior'),
              bullets(
                item(paragraph(text('Preview equals the charge.'))),
                item(paragraph(text('Points match.'))),
              ),
              heading(3, 'Steps to reproduce'),
              paragraph(text('Open the order form.')),
              paragraph(text('Enter a size.')),
            ),
            status: { name: 'To Do' },
            issuetype: { name: 'Bug' },
            labels: [],
            components: [{ name: 'Perps' }],
          },
        };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const data = await fetchJiraIssue('ABC-1', {
    baseUrl: 'https://jira.example.test',
    emailEnv: 'JIRA_TEST_EMAIL',
    apiTokenEnv: 'JIRA_TEST_TOKEN',
  });
  assert.equal(requested.length, 2);
  assert.equal(
    data.description,
    '###### Expected behavior\n\n- Preview equals the charge.\n- Points match.\n\n###### Steps to reproduce\n\nOpen the order form.\n\nEnter a size.',
  );
  assert.deepEqual(data.acceptanceCriteria, ['Preview equals the charge.', 'Points match.']);
  assert.deepEqual(data.stepsToReproduce, ['Open the order form.', 'Enter a size.']);
  assert.equal(data.affectedArea, 'Perps');
  assert.deepEqual(data.comments, ['Ana (2026-10-05): First. Second.']);
});

test('fenced code never ends a section or splits an item, and its lines stay with their item', () => {
  const markdown = [
    '## Steps to reproduce',
    '1. Start the app:',
    '   ```bash',
    '   # start the app',
    '   - not a step',
    '   ```',
    '2. Open the form.',
    '```bash',
    '# a comment at column 0',
    '```',
    '3. Submit.',
    '## Notes',
    'later',
  ].join('\n');
  assert.deepEqual(sectionItems(extractSection(markdown, ['steps to reproduce'])), [
    'Start the app:\n```bash\n# start the app\n- not a step\n```',
    'Open the form.\n```bash\n# a comment at column 0\n```',
    'Submit.',
  ]);
});

test('uniformly indented list items stay siblings; deeper ones nest', () => {
  const body = '## Acceptance Criteria\n  - [ ] a\n  - [ ] b\n    - child of b\n';
  assert.deepEqual(sectionItems(extractSection(body, ['acceptance criteria'])), [
    'a',
    'b\n- child of b',
  ]);
});

test('subheadings inside the criteria prefix their items instead of becoming criteria', () => {
  const markdown = ticketBodyToMarkdown(
    doc(
      heading(4, 'Acceptance criteria'),
      heading(5, 'Mobile'),
      bullets(item(paragraph(text('m1'))), item(paragraph(text('m2')))),
      heading(5, 'Extension'),
      bullets(item(paragraph(text('e1')))),
      heading(4, 'Notes'),
      paragraph(text('later')),
    ),
  );
  assert.deepEqual(sectionItems(extractSection(markdown, ['acceptance criteria'])), [
    'Mobile: m1',
    'Mobile: m2',
    'Extension: e1',
  ]);
});

test('headings with emoji, a trailing parenthetical or a colon still match', () => {
  assert.equal(
    extractSection('### :white_check_mark: Acceptance Criteria (AC):\n- one', [
      'acceptance criteria',
    ]),
    '- one',
  );
  assert.equal(
    extractSection('## ✅ Acceptance criteria\n- one', ['acceptance criteria']),
    '- one',
  );
});

test('captions, layouts, decision lists and nested task lists keep their words apart', () => {
  const markdown = ticketBodyToMarkdown(
    doc(
      {
        type: 'mediaSingle',
        content: [
          { type: 'media', attrs: { id: 'x' } },
          { type: 'caption', content: [text('Fee preview screenshot')] },
        ],
      },
      {
        type: 'layoutSection',
        content: [
          {
            type: 'layoutColumn',
            content: [
              heading(2, 'Acceptance criteria'),
              bullets(item(paragraph(text('A1'))), item(paragraph(text('A2')))),
            ],
          },
          { type: 'layoutColumn', content: [paragraph(text('Right column'))] },
        ],
      },
      {
        type: 'decisionList',
        content: [
          { type: 'decisionItem', content: [text('Decision one')] },
          { type: 'decisionItem', content: [text('Decision two')] },
        ],
      },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { state: 'TODO' }, content: [text('parent')] },
          {
            type: 'taskList',
            content: [
              { type: 'taskItem', attrs: { state: 'DONE' }, content: [text('child1')] },
              { type: 'taskItem', attrs: { state: 'TODO' }, content: [text('child2')] },
            ],
          },
        ],
      },
    ),
  );
  assert.equal(
    markdown,
    [
      'Fee preview screenshot',
      '',
      '## Acceptance criteria',
      '',
      '- A1',
      '- A2',
      '',
      'Right column',
      '',
      '- Decision one',
      '- Decision two',
      '',
      '- (todo) parent',
      '  - (done) child1',
      '  - (todo) child2',
    ].join('\n'),
  );
  assert.deepEqual(sectionItems(extractSection(markdown, ['acceptance criteria'])), [
    'A1',
    'A2',
    'Right column',
    'Decision one',
    'Decision two',
    'parent\n- (done) child1\n- (todo) child2',
  ]);
});

test('fetchJiraIssue finds deep criteria on the ticket heading levels, not the shifted ones', async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
    delete process.env.JIRA_DEEP_EMAIL;
    delete process.env.JIRA_DEEP_TOKEN;
  });
  process.env.JIRA_DEEP_EMAIL = 'bot@example.test';
  process.env.JIRA_DEEP_TOKEN = 'token';
  globalThis.fetch = async (input) => {
    const body = String(input).includes('/comment')
      ? { comments: [] }
      : {
          key: 'ABC-2',
          fields: {
            summary: 's',
            description: doc(
              heading(4, 'Acceptance criteria'),
              heading(5, 'Mobile'),
              bullets(item(paragraph(text('m1')))),
              heading(5, 'Extension'),
              bullets(item(paragraph(text('e1')))),
            ),
            status: { name: 'To Do' },
            issuetype: { name: 'Task' },
            labels: [],
            components: [],
          },
        };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const data = await fetchJiraIssue('ABC-2', {
    baseUrl: 'https://jira.example.test',
    emailEnv: 'JIRA_DEEP_EMAIL',
    apiTokenEnv: 'JIRA_DEEP_TOKEN',
  });
  assert.deepEqual(data.acceptanceCriteria, ['Mobile: m1', 'Extension: e1']);
  assert.match(data.description ?? '', /^###### Acceptance criteria$/m);
});

test('bold criteria and bold continuation paragraphs stay criteria, through to TASK.md', async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
    delete process.env.JIRA_BOLD_EMAIL;
    delete process.env.JIRA_BOLD_TOKEN;
  });
  process.env.JIRA_BOLD_EMAIL = 'bot@example.test';
  process.env.JIRA_BOLD_TOKEN = 'token';
  const bold = (value: string) => text(value, [{ type: 'strong' }]);
  globalThis.fetch = async (input) => {
    const body = String(input).includes('/comment')
      ? { comments: [] }
      : {
          key: 'ABC-3',
          fields: {
            summary: 's',
            description: doc(
              heading(2, 'Acceptance criteria'),
              paragraph(bold('Preview equals the charge.')),
              paragraph(bold('Points match.')),
              heading(2, 'Steps to reproduce'),
              ordered(
                item(
                  paragraph(text('Open the form.')),
                  paragraph(bold('Use a discounted account.')),
                ),
              ),
            ),
            status: { name: 'To Do' },
            issuetype: { name: 'Bug' },
            labels: [],
            components: [],
          },
        };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const data = await fetchJiraIssue('ABC-3', {
    baseUrl: 'https://jira.example.test',
    emailEnv: 'JIRA_BOLD_EMAIL',
    apiTokenEnv: 'JIRA_BOLD_TOKEN',
  });
  assert.deepEqual(data.acceptanceCriteria, [
    '**Preview equals the charge.**',
    '**Points match.**',
  ]);
  assert.equal(
    renderAcceptanceCriteria(data.acceptanceCriteria ?? []),
    '- **Preview equals the charge.**\n- **Points match.**',
  );
  assert.deepEqual(data.stepsToReproduce, ['Open the form.\n**Use a discounted account.**']);
});

test('a line that only starts with inline backticks is not a fence', () => {
  const body = [
    '## Steps to reproduce',
    '```yarn start``` then open the page',
    '## Acceptance Criteria',
    '- [ ] a',
    '- [ ] b',
  ].join('\n');
  assert.deepEqual(sectionItems(extractSection(body, ['acceptance criteria'])), ['a', 'b']);
  assert.equal(extractSection(body, ['steps to reproduce']), '```yarn start``` then open the page');
});

test('a list item ending in a colon is not a section label', () => {
  const body = [
    '## Steps to reproduce',
    '1. Open the form.',
    '   - Expected result:',
    '     - error shown',
    '2. Submit.',
  ].join('\n');
  assert.equal(extractSection(body, ['expected result']), '');
});

test('a bold label right before a list groups it; a bold line on its own stays a criterion', () => {
  const grouped = [
    '## Acceptance Criteria',
    '**Mobile**',
    '- m1',
    '- m2',
    '**Extension**',
    '- e1',
  ].join('\n');
  assert.deepEqual(sectionItems(extractSection(grouped, ['acceptance criteria'])), [
    'Mobile: m1',
    'Mobile: m2',
    'Extension: e1',
  ]);
  // A bold paragraph continuing an item stays with that item, even with siblings after it.
  const bold = (value: string) => text(value, [{ type: 'strong' }]);
  for (const list of [bullets, ordered]) {
    const markdown = ticketBodyToMarkdown(
      doc(
        heading(2, 'Acceptance criteria'),
        list(
          item(paragraph(text('First criterion')), paragraph(bold('Important'))),
          item(paragraph(text('Second criterion'))),
          item(paragraph(text('Third'))),
        ),
      ),
    );
    assert.deepEqual(sectionItems(extractSection(markdown, ['acceptance criteria'])), [
      'First criterion\n**Important**',
      'Second criterion',
      'Third',
    ]);
  }
  const plain = '## Acceptance Criteria\n\n**Preview equals the charge.**\n\n**Points match.**';
  assert.deepEqual(sectionItems(extractSection(plain, ['acceptance criteria'])), [
    '**Preview equals the charge.**',
    '**Points match.**',
  ]);
});

test('labeled AC paragraphs preserve authored order and stop before unrelated prose', () => {
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      [
        'The preview changes after editing its amount.',
        '',
        'AC1: A new amount shows a loading placeholder.',
        '',
        'AC2: The quote belongs to the amount on screen.',
        'Changing the amount while loading is covered.',
        '',
        'AC3: Invalid amount text is handled explicitly.',
        '',
        'AC4: Capture the loading and resolved states.',
        '',
        'Release note: no change to the current release.',
      ].join('\n'),
    ),
    [
      'A new amount shows a loading placeholder.',
      'The quote belongs to the amount on screen.\nChanging the amount while loading is covered.',
      'Invalid amount text is handled explicitly.',
      'Capture the loading and resolved states.',
    ],
  );
});

test('labeled AC lines accept a colon, period, parenthesis or spaced dash', () => {
  for (const separator of [':', '.', ')', ' -', ' –', ' —'])
    assert.deepEqual(
      acceptanceCriteriaFromMarkdown(
        `Fix the row.\n\nAC-1${separator} Show the token.\nStack the price.\nAC2${separator} Show the balance.`,
      ),
      ['Show the token.\nStack the price.', 'Show the balance.'],
      separator,
    );
  assert.deepEqual(acceptanceCriteriaFromMarkdown('## Acceptance criteria\n- AC-1) Works.'), [
    'Works.',
  ]);
});

test('a labeled criterion can open with a reference to another one', () => {
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      'AC-1. Show an error.\nAC-2 - AC-3 error text is announced.\nAC-3. Show a second error.',
    ),
    ['Show an error.', 'AC-3 error text is announced.', 'Show a second error.'],
  );
  for (const text of ["AC-1's error is announced.", 'AC-1 error text is announced.', 'AC-3’s too.'])
    assert.deepEqual(acceptanceCriteriaFromMarkdown(`AC-1. Show an error.\nAC-2 - ${text}`), [
      'Show an error.',
      text,
    ]);
});

test('a deeper indented fence line inside a code block does not close it', () => {
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      '```md\n    ```\nAC-1: Example only.\n```\n\nAC-2: Real criterion.',
    ),
    ['Real criterion.'],
  );
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      '- Steps\n  - ```md\n    AC-1: Example only.\n    ```\n\nAC-2: Real criterion.',
    ),
    ['Real criterion.'],
  );
});

test('code in a list item cannot introduce or hide labeled criteria', () => {
  for (const fence of ['```', '~~~'])
    assert.deepEqual(
      acceptanceCriteriaFromMarkdown(
        `- ${fence}text\n  AC-1. Example only.\n  ${fence}\n\nAC-2. Real criterion.`,
      ),
      ['Real criterion.'],
    );
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown('- ```text\n  AC-1. Unclosed.\nAC-2. Real criterion.'),
    ['Real criterion.'],
  );
});

test('prose that mentions an AC number is not a criterion', () => {
  for (const prose of [
    'AC-1 says the row stacks.',
    'AC-1 is covered.',
    'AC-1, AC-2 and AC-3 agree.',
    'AC-1 - AC-3 are covered.',
    'AC-12 - AC-14 are covered.',
    'AC-1.5 is a draft.',
    'AC-1-style rows stack.',
    'The row follows AC-1. Then it stacks.',
    '```text\nAC-1. A code example.\nAC-2) Another.\n```',
  ])
    assert.deepEqual(acceptanceCriteriaFromMarkdown(prose), [], prose);
});

test('an explicit acceptance section wins over other labeled paragraphs', () => {
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      'AC1: Historical example.\n\n## Acceptance Criteria\n- Current criterion.\n\n## Notes\nAC2: Another example.',
    ),
    ['Current criterion.'],
  );
});

test('fenced and unlabeled prose cannot introduce acceptance criteria', () => {
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      '```text\nAC1: A code example.\n```\n\nThe result should look ready.',
    ),
    [],
  );
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      'AC1: Current criterion.\n\n~~~text\nAC2: A code example.\n~~~\n\nNotes:',
    ),
    ['Current criterion.'],
  );
});

test('an explicitly empty heading or label suppresses retired AC paragraphs', () => {
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      '## Acceptance Criteria\n\n## Previous requirements\nAC1: Keep retired behavior.',
    ),
    [],
  );
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      'Acceptance criteria:\n\nPrevious requirements:\nAC1: Keep retired behavior.',
    ),
    [],
  );
});

test('Jira criterion link marks drop with their label while actual ticket links survive task rendering', () => {
  const base = 'https://consensyssoftware.atlassian.net/browse/';
  const linked = (key: string) => text(key, [{ type: 'link', attrs: { href: `${base}${key}` } }]);
  const markdown = ticketBodyToMarkdown(
    doc(
      heading(2, 'Acceptance criteria'),
      bullets(
        item(
          paragraph(
            linked('AC-4'),
            text(': complete review, see '),
            linked('TAT-4506'),
            text(', '),
            linked('TTT-123'),
            text(' and '),
            linked('MMQA-456'),
            text('.'),
          ),
        ),
      ),
    ),
  );
  const criteria = acceptanceCriteriaFromMarkdown(markdown);
  const rendered = renderAcceptanceCriteria(criteria);
  assert.match(rendered, /^- complete review/);
  assert.doesNotMatch(rendered, /browse\/AC-4/);
  for (const key of ['TAT-4506', 'TTT-123', 'MMQA-456']) {
    assert.ok(rendered.includes(`[${key}](${base}${key})`));
  }
});

test('wiki and inherited Markdown remove only matching criterion Jira destinations', () => {
  const base = 'https://consensyssoftware.atlassian.net/browse/';
  for (const source of [`[AC-4|${base}AC-4]`, `[AC-4](${base}AC-4?focusedCommentId=1)`]) {
    assert.equal(
      ticketBodyToMarkdown(`${source}: review, [TAT-4506](${base}TAT-4506)`),
      `AC-4: review, [TAT-4506](${base}TAT-4506)`,
    );
  }
  for (const source of [
    '[AC-4](https://docs.example/criteria/AC-4)',
    `[review ticket](${base}TAT-4506)`,
    `[AC-4](${base}TAT-4506)`,
  ])
    assert.equal(ticketBodyToMarkdown(source), source);
});

test('Jira registers a prose Expected behaviour section as an acceptance criterion', async (t) => {
  const emailEnv = 'JIRA_BEHAVIOUR_TEST_EMAIL';
  const apiTokenEnv = 'JIRA_BEHAVIOUR_TEST_TOKEN';
  const previous = { [emailEnv]: process.env[emailEnv], [apiTokenEnv]: process.env[apiTokenEnv] };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env[emailEnv] = 'bot@example.test';
  process.env[apiTokenEnv] = 'test-token';
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof globalThis.fetch>[0]) => {
    assert.ok(String(input).startsWith('https://jira.example.test/rest/api/3/issue/ABC-4?'));
    return new Response(
      JSON.stringify({
        key: 'ABC-4',
        fields: {
          summary: 'A dialog blocks the form',
          description: doc(
            heading(3, 'Impact'),
            paragraph(text('The form cannot be used.')),
            heading(3, 'Expected behaviour'),
            paragraph(text('The dialog remains dismissible.')),
            heading(3, 'Actual behaviour'),
            paragraph(text('The dialog blocks the form.')),
          ),
          status: { name: 'To Do' },
          issuetype: { name: 'Bug' },
          labels: [],
          components: [],
          attachment: [],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  const data = await fetchJiraIssue(
    'ABC-4',
    { baseUrl: 'https://jira.example.test', emailEnv, apiTokenEnv },
    { includeComments: false },
  );
  assert.deepEqual(data.acceptanceCriteria, ['The dialog remains dismissible.']);
});

test('British expected-outcome headings are a fallback below explicit acceptance criteria', () => {
  const expected =
    '## Expected behaviour\nThe dialog remains dismissible.\n\n## Actual behaviour\nThe dialog blocks the form.';
  assert.deepEqual(acceptanceCriteriaFromMarkdown(expected), ['The dialog remains dismissible.']);
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      `${expected}\n\n## Acceptance Criteria\n- Keep the authored requirement.`,
    ),
    ['Keep the authored requirement.'],
  );
});

test('observed Expected labels supply criteria only when no acceptance section is authored', () => {
  const body = 'Expected:\nThe dialog remains dismissible.\n\nActual:\nThe dialog blocks the form.';
  assert.deepEqual(acceptanceCriteriaFromMarkdown(body), ['The dialog remains dismissible.']);
  assert.deepEqual(
    acceptanceCriteriaFromMarkdown(
      `${body}\n\n## Acceptance criteria\n- Keep the authored requirement.`,
    ),
    ['Keep the authored requirement.'],
  );
});

test('an observed Added acceptance criteria section extends authored criteria in order', () => {
  const body = [
    '## Acceptance criteria',
    '- Preserve the existing output.',
    '## Scope extended',
    'An additional supported case is required.',
    '## Added acceptance criteria',
    '- Include the added case.',
    '- Cover it with a regression.',
    '## Notes',
    'Unrelated notes.',
  ].join('\n');
  assert.deepEqual(acceptanceCriteriaFromMarkdown(body), [
    'Preserve the existing output.',
    'Include the added case.',
    'Cover it with a regression.',
  ]);
});

test('nested added criteria retain their existing group and are not collected twice', () => {
  const body =
    '## Acceptance criteria\n- Preserve the existing output.\n### Added acceptance criteria\n- Include the added case.\n## Notes\nUnrelated notes.';
  assert.deepEqual(acceptanceCriteriaFromMarkdown(body), [
    'Preserve the existing output.',
    'Added acceptance criteria: Include the added case.',
  ]);
});

test('ticket criteria drop authored AC labels and never include a bare heading', () => {
  const body = [
    '## Acceptance Criteria',
    '- AC-1: Works on web',
    '- **AC2:** Works on Android',
    '- AC-3 and AC-4 agree',
    '- # of retries is 3',
    '',
    '### End to end',
    '- [ ] AC-7: That recipe passes',
    '',
    '### Finish',
    '- AC-13:',
    '  README covers both models',
    '- ## Notes',
    '- ### Release',
    '  - AC-14 is in the changelog',
  ].join('\n');
  assert.deepEqual(acceptanceCriteriaFromMarkdown(body), [
    'Works on web',
    'Works on Android',
    'AC-3 and AC-4 agree',
    '# of retries is 3',
    'End to end: That recipe passes',
    'Finish: README covers both models',
    'Finish: Release\n- AC-14 is in the changelog',
  ]);
});

test('reproduction steps keep a leading AC label', () => {
  assert.deepEqual(sectionItems('- AC-1: open the form\n- ### Later\n- Submit'), [
    'AC-1: open the form',
    'Submit',
  ]);
});
