import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DiagramDraft,
  diagramPatch,
  diagramPatchMessage,
  extractDiagramBlocks,
  hasDiagramBlock,
  replaceDiagram,
} from './drop-diagram-model.js';

const MD = 'text/markdown';
const HTML = 'text/html';
const sources = (text: string, type: string) =>
  extractDiagramBlocks(text, type).map(({ source }) => source);

test('Markdown blocks are closed mermaid fences that no other fence contains', () => {
  const text = [
    '# Plan',
    '```mermaid',
    '',
    'graph TD',
    '  A --> B',
    '```',
    '````md',
    '```mermaid',
    'only an example',
    '```',
    '````',
    '  ~~~ mermaid title',
    '  graph LR',
    '    C --> D',
    '  ~~~',
    '```mermaidx',
    'no',
    '```',
    '```mermaid',
    'never closed',
  ].join('\n');
  const blocks = extractDiagramBlocks(text, MD);
  assert.deepEqual(
    blocks.map(({ id, source, line }) => ({ id, source, line })),
    [
      { id: 'mermaid-1', source: 'graph TD\n  A --> B', line: 4 },
      { id: 'mermaid-2', source: 'graph LR\n  C --> D', line: 13 },
    ],
  );
  assert.match(blocks[0]!.sourceHash, /^[0-9a-f]{40}$/);
  assert.equal(
    replaceDiagram(text, MD, blocks[1]!, 'graph LR\n  C --> E\n  E --> D'),
    text.replace('    C --> D', '    C --> E\n    E --> D'),
  );
});

test('a byte order mark before the first fence changes no offset', () => {
  const text = '\ufeff```mermaid\ngraph TD\n  A --> B\n```\n';
  const [block] = extractDiagramBlocks(text, 'text/markdown');
  assert.equal(block?.source, 'graph TD\n  A --> B');
  assert.equal(
    replaceDiagram(text, 'text/markdown', block!, 'graph TD\n  A --> C'),
    text.replace('A --> B', 'A --> C'),
  );
});

test('looking for a diagram stops at the first block', () => {
  const block = '```mermaid\ngraph TD\n```\n';
  assert.equal(hasDiagramBlock(block, 'text/markdown'), true);
  assert.equal(hasDiagramBlock('Only the word mermaid', 'text/markdown'), false);
  assert.equal(hasDiagramBlock('<pre class="mermaid">graph TD</pre>', 'text/html'), true);
  assert.equal(hasDiagramBlock('<!-- <pre class="mermaid">x</pre> -->', 'text/html'), false);
  let read = 0;
  const many = Object.assign(Object(block.repeat(5000)), {
    split: (separator: string) => {
      const lines = block.repeat(5000).split(separator);
      return {
        *[Symbol.iterator]() {
          for (const line of lines) {
            read += 1;
            yield line;
          }
        },
      };
    },
  });
  assert.equal(hasDiagramBlock(many, 'text/markdown'), true);
  assert.equal(read, 3);
});

test('HTML blocks are pre.mermaid elements outside comments, scripts and attributes', () => {
  const text = [
    '<!-- <pre class="mermaid">no</pre> -->',
    '<script>const s = `<pre class="mermaid">no</pre>`;</script>',
    `<p data-x='<pre class="mermaid">no</pre>'>text</p>`,
    '<pre class="mermaid-like">no</pre><pre data-class="mermaid">no</pre>',
    `<pre title='use class="mermaid" here'>no</pre>`,
    '<PRE id=a class="wide mermaid">',
    'graph TD',
    '  A["1 &lt; 2 &amp; x<br/>y"] --> B',
    '  B --> C',
    '</PRE>',
    "<pre class='mermaid'>graph LR; <b>X</b> --> Y</pre>",
    '<pre class=mermaid>graph LR; X["&nbsp;"] --> Y</pre>',
  ].join('\n');
  const blocks = extractDiagramBlocks(text, HTML);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0]!.source, 'graph TD\n  A["1 < 2 & x<br/>y"] --> B\n  B --> C');
  assert.equal(blocks[0]!.readOnly, undefined);
  assert.match(blocks[1]!.readOnly ?? '', /nested HTML/);
  assert.match(blocks[2]!.readOnly ?? '', /entities/);

  // Markup typed into a diagram stays text, and untouched lines keep their exact bytes.
  const next = `${blocks[0]!.source}\n  C["</pre><script>x()</script>"] --> D`;
  const replaced = replaceDiagram(text, HTML, blocks[0]!, next);
  assert.equal(
    replaced,
    text.replace(
      '  B --> C\n',
      '  B --> C\n  C["&lt;/pre&gt;&lt;script&gt;x()&lt;/script&gt;"] --&gt; D\n',
    ),
  );
  assert.equal(sources(replaced, HTML)[0], next);
  assert.throws(() => replaceDiagram(text, HTML, blocks[1]!, 'graph TD'), /nested HTML/);
});

test('lines the edit left alone keep their spelling, also when another line reads the same', () => {
  const text = '<pre class=mermaid>\ngraph TD\nA --> B\nA --&gt; B\nA --&#62; B\n</pre>';
  const [block] = extractDiagramBlocks(text, HTML);
  assert.equal(
    replaceDiagram(text, HTML, block!, 'graph LR\nA --> B\nX\nA --> B\nA --> B'),
    text.replace('TD', 'LR').replace('A --> B\n', 'A --> B\nX\n'),
  );
});

test('edits at both ends of a very long diagram rewrite no other line', () => {
  const rows = Array.from({ length: 4000 }, (_, index) => `A${index} --> B`).join('\n');
  const text = `<pre class=mermaid>\ngraph TD\n${rows}\n</pre>`;
  const [block] = extractDiagramBlocks(text, HTML);
  assert.equal(
    replaceDiagram(text, HTML, block!, `graph LR\n${rows}`),
    text.replace('graph TD', 'graph LR'),
  );
  assert.equal(
    replaceDiagram(text, HTML, block!, `graph TD\n${rows}`.replace('A3999 ', 'Z ')),
    text.replace('A3999 --> B', 'Z --&gt; B'),
  );
  assert.equal(
    replaceDiagram(text, HTML, block!, `graph LR\n${rows}`.replace('A3999 ', 'Z ')),
    text.replace('graph TD', 'graph LR').replace('A3999 --> B', 'Z --&gt; B'),
  );
  const cut = rows.slice(rows.indexOf('A300 '));
  assert.equal(
    replaceDiagram(text, HTML, block!, `graph TD\n${cut}`.replace('A3999 ', 'Z ')),
    text.replace(rows, cut).replace('A3999 --> B', 'Z --&gt; B'),
  );
});

test('a very long diagram that writes one line in two ways refuses a wide edit', () => {
  const rows = Array.from({ length: 4000 }, (_, index) => `A${index} --> B`).join('\n');
  const text = `<pre class=mermaid>\ngraph TD\nX --> Y\nX --&gt; Y\n${rows}\n</pre>`;
  const [block] = extractDiagramBlocks(text, HTML);
  const next = block!.source.replace('graph TD', 'graph LR').replace('A3999 ', 'Z ');
  assert.throws(() => replaceDiagram(text, HTML, block!, next), /too long/);
});

test('CRLF documents keep their line ends', () => {
  const text = 'a\r\n```mermaid\r\ngraph TD\r\n  A --> B\r\n```\r\n';
  const [block] = extractDiagramBlocks(text, MD);
  assert.equal(block!.source, 'graph TD\n  A --> B');
  assert.equal(
    replaceDiagram(text, MD, block!, 'graph TD\n  A --> C\n  C --> B'),
    'a\r\n```mermaid\r\ngraph TD\r\n  A --> C\r\n  C --> B\r\n```\r\n',
  );
});

test('an edit is refused for another source, an empty diagram, or text that closes the fence', () => {
  const text = '```mermaid\ngraph TD\n```\n';
  const [block] = extractDiagramBlocks(text, MD);
  const changed = text.replace('TD', 'LR');
  assert.throws(() => replaceDiagram(changed, MD, block!, 'graph BT'), /changed since/);
  assert.throws(() => replaceDiagram('', MD, block!, 'graph BT'), /changed since/);
  assert.throws(() => replaceDiagram(text, MD, block!, ' \n'), /empty/);
  assert.throws(() => replaceDiagram(text, MD, block!, 'graph TD\n```\n# out'), /early/);
});

test('undo joins quick typing but not a paste, and an edit after undo drops redo', () => {
  const [block] = extractDiagramBlocks('```mermaid\ng\n```', MD);
  const draft = new DiagramDraft({ sha256: 'sha', contentType: MD }, block!);
  draft.edit('gr', 1000);
  draft.edit('gra', 1100);
  draft.edit('graph', 1200);
  assert.equal(draft.dirty, true);
  draft.undo();
  assert.equal(draft.value, 'gra');
  draft.undo();
  assert.deepEqual([draft.value, draft.canUndo, draft.dirty], ['g', false, false]);
  draft.undo();
  draft.redo();
  assert.equal(draft.value, 'gra');
  draft.edit('x', 5001);
  assert.deepEqual([draft.canRedo, draft.canUndo], [false, true]);
});

test('a proposal names the drop SHA, block and source hash, and its fence holds the diff', () => {
  // The document ends in context lines a careless trim would cut from the patch.
  const text = '````mermaid\ngraph TD\n````\n\n  \n';
  const [block] = extractDiagramBlocks(text, MD);
  const draft = new DiagramDraft({ sha256: 'd'.repeat(64), contentType: MD }, block!);
  draft.edit('graph LR');
  const patch = diagramPatch({ id: 'id-1', fileName: 'plan.md' }, text, draft);
  assert.deepEqual(
    [patch.dropId, patch.sha256, patch.blockId, patch.sourceHash],
    ['id-1', 'd'.repeat(64), 'mermaid-1', block!.sourceHash],
  );
  assert.match(patch.diff, /\n-graph TD\n\+graph LR\n/);
  const sent = diagramPatchMessage(patch, { title: 'The\nplan', slug: 'plan' });
  for (const part of [
    '"The plan" (`/plan`)',
    patch.sha256,
    patch.sourceHash,
    '`mermaid-1`',
    '`text/markdown`',
  ])
    assert.ok(sent.includes(part), part);
  assert.ok(sent.includes(`\n${patch.diff}\`\`\`\`\``), 'the diff is sent verbatim');
  assert.match(sent, /\n`{5}diff\n[\s\S]*\n`{5}$/);
});
