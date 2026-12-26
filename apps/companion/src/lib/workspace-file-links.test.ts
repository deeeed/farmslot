import assert from 'node:assert/strict';
import test from 'node:test';

import { buildChatSessionMentionIndex } from '@farmslot/protocol';

import { ENRICHED_INLINE_FILE_LINK_REGEX } from '../t3/lib/enrichedLinkPresentation';
import { markdownWithInlineFileLinks } from '../t3/lib/markdownInlineFileLinks';
import { sessionMentionInlineCodeLink } from '../t3/lib/markdownLinks';

import { workspaceFileLinkFilter, workspaceIndexQuery } from './workspace-file-links';

const cwd = '/Users/me/distinguished-engineer';
const PATHS = [
  '02-org-adoption/CONTEXT.md',
  'NOW.md',
  'README.org',
  'a.ts',
  'docs/Zed.md',
  'docs/zed.md',
  'example.com/setup.md',
];
const SESSION = '68a4ca41-0b6e-4c1f-9d2a-5e7f8a9b0c1d';
const mention = sessionMentionInlineCodeLink(
  buildChatSessionMentionIndex([
    { id: SESSION, executionNodeId: 'macpro', name: 'mm-harness-perf-architecture' },
  ]),
);
const link = (markdown: string, paths: readonly string[] | undefined = PATHS) =>
  markdownWithInlineFileLinks(
    markdown,
    ENRICHED_INLINE_FILE_LINK_REGEX,
    mention,
    workspaceFileLinkFilter(paths, cwd),
  );

test('a relative path in the workspace links, at its line and through ./', () => {
  for (const code of [
    '02-org-adoption/CONTEXT.md',
    'NOW.md:3',
    './NOW.md',
    'a.ts:4:2',
    'docs/Zed.md',
    'docs/zed.md',
    'docs/../NOW.md',
    'README.org:12',
    'example.com/setup.md',
  ])
    assert.equal(link(`See \`${code}\`.`), `See [${code}](<${code}>).`);
});

test('a relative path outside the workspace stays plain inline code', () => {
  const plain =
    'Not `templates/debrief.md`, `templates/debrief.md:3`, `../other/x.md`, `./docs` or `now.md:1`.';
  assert.equal(link(plain), plain);
  assert.equal(link(plain, []), plain);
});

test('absolute and home paths stay linked for the gateway to decide', () => {
  for (const code of [
    `${cwd}/dist/ignored.js`,
    '/Users/me/farmslot/templates/debrief.md',
    '~/a.md',
  ])
    assert.equal(link(`\`${code}\``), `[${code}](<${code}>)`);
});

test('session mentions, drops and explicit links do not depend on the index', () => {
  const view = `farmslot://view/#native?sessionId=${SESSION}&executionNodeId=macpro`;
  const written = [
    '[debrief](file:///Users/me/farmslot/templates/debrief.md)',
    '[debrief](templates/debrief.md)',
    '[`templates/debrief.md`](templates/debrief.md)',
    '[site](https://example.com/templates/debrief.md)',
    `[chat](${view})`,
    'https://example.com/templates/debrief.md',
  ].join('\n\n');
  for (const paths of [PATHS, [], undefined]) {
    assert.equal(link(written, paths), written);
    assert.equal(
      link('`mm-harness-perf-architecture`', paths),
      `[\`mm-harness-perf-architecture\`](<${view}>)`,
    );
  }
});

test('before the first index, relative paths wait as code', () => {
  const filter = workspaceFileLinkFilter(undefined, cwd);
  assert.equal(filter('NOW.md:3'), false);
  assert.equal(filter('/Users/me/x.md'), true);
});

test('the index query names the session and its worker lease, not its folder', () => {
  const worker = { runId: 'r', contextId: 'c', generation: 'g', leaseId: 'l' };
  const target = { sessionId: 's', executionNodeId: 'local', cwd };
  assert.deepEqual(workspaceIndexQuery(target, 'me').params, {
    sessionId: 's',
    executionNodeId: 'local',
  });
  assert.deepEqual(workspaceIndexQuery({ ...target, worker }, 'me').params, {
    sessionId: 's',
    executionNodeId: 'local',
    worker,
  });
});
