import assert from 'node:assert/strict';
import test from 'node:test';

import { ENRICHED_INLINE_FILE_LINK_REGEX } from './enrichedLinkPresentation';
import { markdownWithInlineFileLinks } from './markdownInlineFileLinks';

const link = (markdown: string) =>
  markdownWithInlineFileLinks(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

test('inline code naming a file becomes a link the renderer draws as a chip', () => {
  assert.equal(link('See `src/demo.ts:3` now.'), 'See [src/demo.ts:3](<src/demo.ts:3>) now.');
  assert.equal(link('Edit `./a[1].ts`'), 'Edit [./a\\[1\\].ts](<./a\\[1\\].ts>)');
});

test('other code, fenced code and code inside a link label stay as written', () => {
  assert.equal(link('Run `yarn test` then `x + y`.'), 'Run `yarn test` then `x + y`.');
  const fenced = '```ts\nconst p = `src/demo.ts:3`;\n```\nafter `src/demo.ts`';
  assert.equal(
    link(fenced),
    '```ts\nconst p = `src/demo.ts:3`;\n```\nafter [src/demo.ts](<src/demo.ts>)',
  );
  assert.equal(link('[`src/demo.ts`](src/demo.ts)'), '[`src/demo.ts`](src/demo.ts)');
});

test('indented code, a fence in a blockquote and a mixed link label stay as written', () => {
  const indented = 'Paths:\n\n    const path = `src/demo.ts`;\n\nthen `src/demo.ts`';
  assert.equal(
    link(indented),
    'Paths:\n\n    const path = `src/demo.ts`;\n\nthen [src/demo.ts](<src/demo.ts>)',
  );
  const quoted = '> ```ts\n> const p = `src/demo.ts:3`;\n> ```\n> see `src/demo.ts:3`';
  assert.equal(
    link(quoted),
    '> ```ts\n> const p = `src/demo.ts:3`;\n> ```\n> see [src/demo.ts:3](<src/demo.ts:3>)',
  );
  const label = '[the `src/demo.ts` greeting](src/demo.ts:32) and `notes/plan.md`';
  assert.equal(
    link(label),
    '[the `src/demo.ts` greeting](src/demo.ts:32) and [notes/plan.md](<notes/plan.md>)',
  );
});

test('tilde fences, HTML tags/comments, reference links, and escaped backticks stay safe', () => {
  const tildeFence = '~~~ts\nconst p = `src/demo.ts:3`;\n~~~\nsee `src/real.ts:9`';
  assert.equal(
    link(tildeFence),
    '~~~ts\nconst p = `src/demo.ts:3`;\n~~~\nsee [src/real.ts:9](<src/real.ts:9>)',
  );

  const htmlTagged =
    '<span data-path="`src/ignored.ts`">ok</span> <!-- `src/comment.ts` --> `src/kept.ts`';
  assert.equal(
    link(htmlTagged),
    '<span data-path="`src/ignored.ts`">ok</span> <!-- `src/comment.ts` --> [src/kept.ts](<src/kept.ts>)',
  );

  const refLink = '[`src/ref.ts`][r] and [note] `src/after.ts`\n\n[r]: https://example.com';
  assert.equal(
    link(refLink),
    '[`src/ref.ts`][r] and [note] [src/after.ts](<src/after.ts>)\n\n[r]: https://example.com',
  );

  const escaped = 'Literal \\`src/escaped.ts\\` then `src/live.ts`';
  assert.equal(escaped.includes('`src/live.ts`'), true);
  assert.equal(link(escaped), 'Literal \\`src/escaped.ts\\` then [src/live.ts](<src/live.ts>)');

  const multiTick = 'Use `` src/spaced.ts `` and ``a `src/inner.ts` b``';
  assert.equal(link(multiTick), 'Use [src/spaced.ts](<src/spaced.ts>) and ``a `src/inner.ts` b``');

  // Plain comparison operators `<` / `>` around prose are not mistaken for HTML tags.
  assert.equal(
    link('Check a<b then `src/d.ts` and c>d.'),
    'Check a<b then [src/d.ts](<src/d.ts>) and c>d.',
  );
});

test('fenced code inside list items (including 4+ indent, blank lines, tildes, and streaming) and HTML blocks stay untouched', () => {
  const listWithBlankLineFence = [
    '10. First step',
    '',
    '    ```ts',
    '    const a = `src/inside-list.ts:1`;',
    '',
    '    const b = `src/after-blank.ts:2`;',
    '    ```',
    '',
    '    See `src/list-prose.ts:3`',
  ].join('\n');
  assert.equal(
    link(listWithBlankLineFence),
    [
      '10. First step',
      '',
      '    ```ts',
      '    const a = `src/inside-list.ts:1`;',
      '',
      '    const b = `src/after-blank.ts:2`;',
      '    ```',
      '',
      '    See [src/list-prose.ts:3](<src/list-prose.ts:3>)',
    ].join('\n'),
  );

  const listTildeAndUnclosed = [
    '10. Tilde block:',
    '    ~~~ts',
    '    const x = `src/tilde.ts`;',
    '    ~~~',
    '11. Streaming unclosed:',
    '    ```ts',
    '    const y = `src/streaming.ts`;',
  ].join('\n');
  assert.equal(link(listTildeAndUnclosed), listTildeAndUnclosed);

  // Column-0 fence immediately after a list item (no blank line) ends the list cleanly.
  const listThenCol0Fence = [
    '1. Step one',
    '```bash',
    'echo `src/in-col0-fence.ts`',
    '```',
    'After `src/after-col0.ts`',
  ].join('\n');
  assert.equal(
    link(listThenCol0Fence),
    [
      '1. Step one',
      '```bash',
      'echo `src/in-col0-fence.ts`',
      '```',
      'After [src/after-col0.ts](<src/after-col0.ts>)',
    ].join('\n'),
  );

  const htmlBlock = [
    '<details>',
    '<summary>See `src/in-details.ts`</summary>',
    '</details>',
    '',
    'Outside `src/outside.ts`',
  ].join('\n');
  assert.equal(
    link(htmlBlock),
    [
      '<details>',
      '<summary>See `src/in-details.ts`</summary>',
      '</details>',
      '',
      'Outside [src/outside.ts](<src/outside.ts>)',
    ].join('\n'),
  );
});

test('large documents with fences, links, and pathological unclosed tokens scan cleanly without quadratic blowup', () => {
  const blocks: string[] = [];
  for (let i = 0; i < 400; i++) {
    blocks.push(
      `Paragraph ${i} touches \`src/module-${i}.ts:${i + 1}\` and [link \`src/skip-${i}.ts\`](https://example.com/${i}).`,
      '```ts\nconst ignored = `src/fenced-' + i + '.ts:2`;\n```',
    );
  }
  // Include pathological unmatched backticks, brackets, comments, tags, and link titles.
  blocks.push(
    [
      '`'.repeat(500),
      '['.repeat(500),
      '['.repeat(200) + ']'.repeat(200),
      '<!-- '.repeat(300),
      '<a x="'.repeat(300),
      '[a](b "'.repeat(300),
      'tail `src/final.ts:42`',
    ].join(' '),
  );
  const bigDoc = blocks.join('\n\n');

  const output = link(bigDoc);

  assert.match(output, /\[src\/module-0\.ts:1\]\(<src\/module-0\.ts:1>\)/);
  assert.match(output, /\[src\/module-399\.ts:400\]\(<src\/module-399\.ts:400>\)/);
  assert.match(output, /\[src\/final\.ts:42\]\(<src\/final\.ts:42>\)/);
  assert.doesNotMatch(output, /\[src\/skip-0\.ts\]\(<src\/skip-0\.ts>\)/);
  assert.doesNotMatch(output, /\[src\/fenced-0\.ts:2\]\(<src\/fenced-0\.ts:2>\)/);
});

test('bare and backticked drop links become tappable without rewriting fenced code or markdown links', () => {
  const url = 'farmslot://view/#drops?drop=board';
  const uuidUrl = 'farmslot://view/#drops?drop=066cff5e-535e-46dd-b809-8778f95c913f';
  assert.equal(link(`(${url}).`), `(<${url}>).`);
  assert.equal(link(`[${url}](${url})`), `[${url}](${url})`);
  assert.equal(link(`[\`${url}\`](${url})`), `[\`${url}\`](${url})`);
  assert.equal(
    link(`See ${url}. [Board](${url}) \`${uuidUrl}\``),
    `See <${url}>. [Board](${url}) [\`${uuidUrl}\`](<${uuidUrl}>)`,
  );
  assert.equal(
    link(`Keep \`${uuidUrl} extra\` and \`plain\`.`),
    `Keep \`${uuidUrl} extra\` and \`plain\`.`,
  );
  const fenced = `\`\`\`\n${uuidUrl}\n\`\`\`\n\`${uuidUrl}\``;
  assert.equal(link(fenced), `\`\`\`\n${uuidUrl}\n\`\`\`\n[\`${uuidUrl}\`](<${uuidUrl}>)`);
});
