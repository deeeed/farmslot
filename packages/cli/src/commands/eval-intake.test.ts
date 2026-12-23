import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { evalIntake, type EvalIntakeResult } from './eval-intake.js';
import { redactCredentials } from './eval-intake-redact.js';
import { checkAntiSteering, scrubTicketText } from './eval-intake-text.js';

const cli = fileURLToPath(new URL('../../bin/farmslot.mjs', import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), 'eval-intake-'));
after(() => rmSync(root, { recursive: true, force: true }));
const write = (name: string, text: string) => {
  const file = path.join(root, name);
  writeFileSync(file, text);
  return file;
};

const at = (day: number) => `2026-01-0${day}T10:00:00.000+0000`;
const text = (value: string, href?: string) => ({
  type: 'text',
  text: value,
  ...(href ? { marks: [{ type: 'link', attrs: { href } }] } : {}),
});
const comment = (created: number, body: string, updated = created) => ({
  created: at(created),
  updated: at(updated),
  body,
});
const comments = [
  comment(2, 'Also on Android, see https://example.com/spec.'),
  comment(3, 'Edited later: the fix is in usePriceFeed', 6),
  comment(5, 'Fixed by usePriceFeed in app/hooks/usePriceFeed.ts'),
  // An export may carry only the creation date.
  { created: at(5), body: 'Verified with usePriceFeed' },
];
const histories = [
  {
    created: at(6),
    items: [{ field: 'summary', fromString: 'PERP-42 Price flickers', toString: 'Fix the feed' }],
  },
];
const issue = {
  key: 'PERP-42',
  self: 'https://example.atlassian.net/rest/api/3/issue/1',
  fields: {
    summary: 'Fix the feed',
    created: at(1),
    updated: at(6),
    description: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            text('PerpsView.tsx flickers. Related: '),
            { type: 'inlineCard', attrs: { url: 'https://example.atlassian.net/browse/PERP-41' } },
            text(', '),
            text('an earlier try', 'https://github.com/example/app/pull/7'),
            text(' (PR #7, example/app#7).'),
          ],
        },
      ],
    },
    comment: { comments, total: comments.length },
  },
  changelog: { histories, total: histories.length },
};
const issueFile = write('issue.json', JSON.stringify(issue));

interface CliReply {
  exitCode: number;
  argv: string;
  data?: EvalIntakeResult;
  error?: { code: string; message: string; details?: EvalIntakeResult };
}
/** The real CLI in its own process, with a home that has no gateway. */
function intake(args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliReply> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, 'eval', 'intake', ...args, '--json'],
      { env: { ...process.env, FARMSLOT_HOME: path.join(root, 'home'), ...env } },
      (_error, stdout, stderr) => {
        try {
          resolve(JSON.parse(stdout) as CliReply);
        } catch {
          reject(new Error(`No JSON from the CLI: ${stdout}${stderr}`));
        }
      },
    );
  });
}
const offline = (...args: string[]) =>
  intake(['--jira-json', issueFile, '--before', '2026-01-04', ...args]);

describe('farmslot eval intake', { concurrency: 2 }, () => {
  test('verbatim-scrubbed returns the pre-PR ticket without a ticket or GitHub link', async () => {
    const { data, exitCode } = await offline();
    assert.equal(exitCode, 0);
    assert.ok(data);
    assert.equal(data.mode, 'verbatim-scrubbed');
    assert.match(data.originalText, /^# PERP-42 Price flickers\n/, 'the title before its edit');
    assert.match(data.originalText, /github\.com\/example\/app\/pull\/7/);
    assert.doesNotMatch(data.originalText, /usePriceFeed|Fix the feed/);
    assert.deepEqual([data.commentsIncluded, data.commentsExcluded], [1, 3]);
    assert.match(data.cleanedText, /PerpsView\.tsx flickers/);
    assert.match(data.cleanedText, /an earlier try/, 'a link keeps its label');
    assert.match(data.cleanedText, /https:\/\/example\.com\/spec/, 'other links stay');
    assert.doesNotMatch(data.cleanedText, /PERP-|atlassian|github|#7/i);
    assert.deepEqual([...new Set(data.removedTokens.map(({ kind }) => kind))].sort(), [
      'github-ref',
      'github-url',
      'jira-key',
      'jira-url',
    ]);
    assert.match(data.beforeAfterDiff, /^-# PERP-42 Price flickers\n\+# Price flickers$/m);
    assert.equal(data.antiSteeringCheck.status, 'not-applicable');
    assert.equal(data.objectiveHash, createHash('sha256').update(data.cleanedText).digest('hex'));
    assert.deepEqual(data.warnings, []);
  });

  test('minimal-sanitized accepts a rewrite that names only what the ticket named', async () => {
    const rewrite = write(
      'ok.md',
      '# Price flickers\n\nPerpsView.tsx flickers, also on Android.\n',
    );
    const { data } = await offline('--mode', 'minimal-sanitized', '--sanitized-file', rewrite);
    assert.equal(data?.antiSteeringCheck.status, 'passed');
    assert.equal(data?.cleanedText, readFileSync(rewrite, 'utf8').trim());
  });

  test('minimal-sanitized rejects a rewrite with a new file path or code symbol', async () => {
    const file = write('steering.md', 'The flicker starts in app/hooks/price.ts, in usePriceFeed.');
    const { error, exitCode } = await offline(
      ...['--mode', 'minimal-sanitized', '--sanitized-file', file],
    );
    assert.equal(exitCode, 1);
    assert.equal(error?.code, 'EVAL_INTAKE_STEERING');
    assert.deepEqual(error?.details?.antiSteeringCheck, {
      status: 'rejected',
      introducedPaths: ['app/hooks/price.ts'],
      introducedSymbols: ['usePriceFeed'],
    });
  });

  test('a live read pages through keys-jira and takes the cutoff from the PR', async () => {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    const calls = path.join(root, 'calls.log');
    const { comment: _comment, ...fields } = issue.fields;
    // One row per page, so a reader that stops after the first page loses the rest.
    const replies: Record<string, unknown> = { '*/PERP-42\\?*': { ...issue, fields } };
    comments.forEach((row, start) => {
      replies[`*/comment\\?startAt=${start}\\&*`] = { comments: [row], total: comments.length };
    });
    replies['*/changelog\\?startAt=0\\&*'] = { values: histories, total: histories.length };
    const cases = Object.entries(replies).map(
      ([pattern, reply], index) =>
        `${pattern}) cat '${write(`reply-${index}.json`, JSON.stringify(reply))}' ;;`,
    );
    const shim = (name: string, body: string) =>
      writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`, {
        mode: 0o755,
      });
    shim('keys-jira', `case "$1" in\n${cases.join('\n')}\n*) exit 9 ;;\nesac`);
    shim('gh', `printf '2026-01-05T00:00:00Z\\n2026-01-04T00:00:00Z\\n'`);
    const env = { PATH: `${bin}:${process.env.PATH}`, FARMSLOT_NODE22_BIN: '' };
    const live = await intake(
      ['--jira', 'PERP-42', '--pr', 'example/app#9', '--before', '2026-01-08'],
      env,
    );
    const saved = await evalIntake({ jiraJson: issueFile, before: '2026-01-04' });
    assert.deepEqual(live.data, saved, 'the earlier cutoff and every page are used');
    const recorded = readFileSync(calls, 'utf8').trim().split('\n');
    assert.ok(recorded.some((line) => line.startsWith('gh api ')));
    for (const line of recorded.filter((call) => call.startsWith('keys-jira')))
      assert.match(
        line,
        /^keys-jira \/rest\/api\/3\/issue\/PERP-42(?:\/comment|\/changelog)?\?\S+$/,
        'keys-jira gets only a REST path',
      );
  });

  test('a failed Jira read reports its status and none of the helper output', async () => {
    const bin = path.join(root, 'failing-bin');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'keys-jira'),
      `#!/bin/sh\necho '${MARKER}'\necho '${MARKER} keys-jira: HTTP 401' >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    const reply = await intake(['--jira', 'PERP-42', '--before', '2026-01-04'], {
      PATH: `${bin}:${process.env.PATH}`,
      FARMSLOT_NODE22_BIN: '',
    });
    assert.equal(reply.error?.message, 'keys-jira failed with exit code 1 (HTTP 401)');
    assert.doesNotMatch(JSON.stringify(reply), new RegExp(MARKER));
  });
});

test('a live changelog that stops early is refused', async () => {
  const bin = path.join(root, 'short-bin');
  mkdirSync(bin);
  const { comment: _comment, ...fields } = issue.fields;
  const none = JSON.stringify({ comments: [], total: 0 });
  // The later edit is entry 2, which Jira counts but never returns, or stops counting.
  for (const [index, second] of [
    { values: [], total: 2 },
    { values: [] },
    { values: [], total: 1 },
  ].entries()) {
    const files = [
      write(`short-${index}-issue.json`, JSON.stringify({ ...issue, fields })),
      write(`short-${index}-none.json`, none),
      write(`short-${index}-1.json`, JSON.stringify({ values: histories, total: 2 })),
      write(`short-${index}-2.json`, JSON.stringify(second)),
    ];
    writeFileSync(
      path.join(bin, 'keys-jira'),
      `#!/bin/sh\ncase "$1" in\n*/comment*) cat '${files[1]}' ;;\n*/changelog*startAt=0*) cat '${files[2]}' ;;\n*/changelog*) cat '${files[3]}' ;;\n*) cat '${files[0]}' ;;\nesac\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    try {
      await assert.rejects(evalIntake({ jira: 'PERP-42', before: '2026-01-04' }), {
        code: 'EVAL_INTAKE_HISTORY_MISSING',
      });
    } finally {
      process.env.PATH = previous;
    }
  }
});

test('a request that cannot be placed before the PR is refused', async () => {
  const jiraJson = issueFile;
  for (const [options, code] of [
    [{ jiraJson }, 'EVAL_INTAKE_USAGE'],
    // Without an offset the cutoff would differ between machines.
    [{ jiraJson, before: '2026-01-04T10:00' }, 'EVAL_INTAKE_USAGE'],
    [{ jiraJson, before: '2025-12-31' }, 'EVAL_INTAKE_TICKET_TOO_NEW'],
    [{ jiraJson, before: '2026-01-04', mode: 'minimal-sanitized' }, 'EVAL_INTAKE_USAGE'],
    [{ jiraJson, jira: 'PERP-42', before: '2026-01-04' }, 'EVAL_INTAKE_USAGE'],
  ] as const)
    await assert.rejects(evalIntake(options), { code });
  // Created exactly at the cutoff is not before it.
  const edge = await evalIntake({ jiraJson, before: '2026-01-02T10:00:00Z' });
  assert.equal(edge.commentsIncluded, 0);
});

test('a ticket edited after the cutoff without its full changelog is refused', async () => {
  for (const [index, changelog] of [undefined, { histories, total: 2 }].entries()) {
    const jiraJson = write(`history-${index}.json`, JSON.stringify({ ...issue, changelog }));
    await assert.rejects(evalIntake({ jiraJson, before: '2026-01-04' }), {
      code: 'EVAL_INTAKE_HISTORY_MISSING',
    });
  }
  // Untouched since the cutoff, the ticket needs no history.
  const { comment: _comment, ...fields } = issue.fields;
  const untouched = { ...issue, changelog: undefined, fields: { ...fields, updated: at(2) } };
  const jiraJson = write('untouched.json', JSON.stringify(untouched));
  assert.match((await evalIntake({ jiraJson, before: '2026-01-04' })).cleanedText, /Fix the feed/);
});

const MARKER = 'synthetic-credential-marker';

test('a credential in the ticket never reaches the output', async () => {
  const secrets = [
    `https://user:${MARKER}@files.example/log`,
    `https://user:${MARKER}@github.com/example/app`,
    `https://files.example/log?X-Amz-Signature=${MARKER}&v=1`,
    `https://files.example/log?access_token=${MARKER}`,
    `API_TOKEN=${MARKER}`,
    `Authorization: Basic ${Buffer.from(`user:${MARKER}`).toString('base64')}`,
    `curl -H 'authorization: basic ${MARKER}' -u admin:${MARKER} https://files.example`,
    `sent Basic ${Buffer.from(`user:${MARKER}`).toString('base64')} twice`,
    `Authorization: Digest username="user", response="${MARKER}"`,
    `X-Api-Key: ${MARKER}`,
    `Cookie: a=1; session=${MARKER}`,
    `Cookie: session="${MARKER}"; other='${MARKER}'; third=${MARKER}`,
    `{"cookie": "session=\\"${MARKER}\\"; third=${MARKER}"}`,
    `curl -H "Cookie: session=${MARKER}" https://files.example/kept`,
  ];
  const { comment: _comment, ...fields } = issue.fields;
  const description = `See the log.\n${secrets.join('\n')}`;
  const ticket = { ...issue, fields: { ...fields, description, updated: at(2) } };
  const jiraJson = write('secrets.json', JSON.stringify(ticket));
  const kept = await evalIntake({ jiraJson, before: '2026-01-04' });
  const encoded = Buffer.from(`user:${MARKER}`).toString('base64');
  assert.doesNotMatch(JSON.stringify(kept), new RegExp(`${MARKER}|${encoded}`));
  assert.match(kept.cleanedText, /See the log\./);
  assert.match(kept.cleanedText, /https:\/\/files\.example\/kept/, 'only the header is taken');
  assert.doesNotMatch(kept.cleanedText, /github/);
  const broken = write('broken.json', `{"key": ${MARKER}}`);
  await assert.rejects(evalIntake({ jiraJson: broken, before: '2026-01-04' }), (error: Error) => {
    assert.doesNotMatch(error.message, new RegExp(MARKER));
    return /not valid JSON/.test(error.message);
  });
});

const scrub = (source: string) => scrubTicketText(source, { key: 'PERP-42' }).text;

test('no form of a ticket or GitHub link survives scrubbing', () => {
  for (const source of [
    'x https://github.com/example/app/pull/7/files#diff-1 y',
    'x github.com/example/app/commit/0123abc y',
    'x git@github.com:example/app.git y',
    'x [label|https://github.com/example/app/pull/7] y',
    'x <https://api.github.com/repos/example/app> y',
    'x https://redirect.example/?to=https%3A%2F%2Fgithub.com%2Fexample%2Fapp y',
    'x https://redirect.example/?to=https%253A%252F%252Fgithub.com%252Fexample y',
    'x https://git\u200Bhub.com/example/app y',
    'x https://example.atlassian.net/browse/OTHER-1 y',
    'x https://jira.internal.example/browse/PERP-9 y',
    'x perp-42 PERP-41 y',
    // Removing the first link joins its neighbours into a second one.
    'x git<https://github.com/example/app>hub.com/example/app y',
    'x pull request 7 and PRs #8, #9 y',
    'x commit 0123abcd y',
    // A browser or Markdown reads each of these as the plain link or key.
    'x https://github\u3002com/example/app y',
    'x https://\uFF47ithub.com/example/app y',
    'x github\uFF0Ecom/example/app y',
    'x https://example\uFF61atlassian.net/wiki y',
    'x example.atlassian\u3002net/wiki y',
    'x https://github&#46;com/example/app y',
    'x https://github&#x2e;com/example/app y',
    'x https://github&period;com/example/app y',
    'x github\\.com/example/app y',
    'x https://git%68ub.com/example/app y',
    'x https://redirect.example/?to=https%3A%2F%2Fgithub%E3%80%82com%2Fexample y',
    'x [details](//git%68ub.com/example/app/issues/7 "issue") y',
    "x [details](<https://github.com/example/app> 'an \\' issue') y",
    'x [details](//example.atlassi%61n.net/wiki (page)) y',
    'x [ref]: //git%68ub.com/example/app y',
    'x [![shot](a.png)](//git%68ub.com/example/app "t") y',
    'x git%68ub.com/example/app y',
    'x PERP\u201141 and PERP\\-41 y',
    `x ${'a1'.repeat(20)} y`,
  ]) {
    const cleaned = scrub(source);
    assert.doesNotMatch(
      `${cleaned} ${decodeURIComponent(cleaned)}`,
      /github|git@|atlassian|\/browse\/|perp-?\d|#\d|pull request|[0-9a-f]{7}/i,
      `${source} -> ${cleaned}`,
    );
  }
});

test('a scrubbed link leaves its label and nothing of its address', () => {
  for (const [source, expected] of [
    ['x [details](//git%68ub.com/example/app/issues/7 "issue") y', 'x details y'],
    ["x [wiki](<https://example.atlassian.net/wiki> 'the \\' page') y", 'x wiki y'],
    ['x //redirect.example/?to=git%68ub.com/example/app y', 'x y'],
  ] as const)
    assert.equal(scrub(source), expected);
});

test('scrubbing leaves ordinary ticket text alone', () => {
  for (const source of [
    'Use SHA-256 and ISO-8601 dates; see https://example.com/spec#7.',
    'Step 3: open Perps, set 10x. Expected 100%, got 98.5%.',
    'Basic functionality fails. Authorization: users must log in. See //example.com/a "b".',
    'See [docs](https://example.com/a%20b "Docs") at 100%25 zoom.',
    // Only a disguised link is rewritten; other typography stays as written.
    'Prix\u00A0: 5\u2009€ … \uFF11\uFF12 &amp; C:\\-x \u{1F468}\u200D\u{1F4BB} 東京。大阪',
    '- item\n  - nested\n\n```\nconst a = b[0](c);\n```',
  ])
    assert.equal(scrub(source), source);
});

test('the gate accepts one member written two ways', () => {
  const original = 'Reading cache.user.name and list[0].stale from response.json fails.';
  for (const same of [
    'cache["user"]["name"] is empty',
    'cache["user"].name is empty',
    'list[0]["stale"] is empty',
    'response["json"] fails',
  ])
    assert.equal(checkAntiSteering(original, same).status, 'passed', same);
});

test('redaction leaves ordinary words alone', () => {
  for (const source of [
    'Basic functionality fails; basic auth: see the token list.',
    'Authorization: users must log in. The cookie banner stays.',
  ])
    assert.equal(redactCredentials(source), source);
});

test('the gate judges names of code, not wording', () => {
  const original =
    'In `PerpsView` the call price.format() fails. See src/ui/Price.tsx and log_level.';
  for (const allowed of [
    'The price shown in PerpsView is wrong and/or late (e.g. on Android).',
    'The price (late on Android) is wrong. Open the user Profile...',
    'price["format"]() fails, see [the "late" price].',
    'Price.tsx calls price.format() with log_level.',
  ])
    assert.equal(checkAntiSteering(original, allowed).status, 'passed', allowed);
  for (const steering of [
    'Fix src/ui/Other.tsx',
    'Fix Other.tsx',
    'Fix src/ui',
    'Use formatPrice',
    'Use format_price',
    'Use `memoize`',
    'Use memoize()',
    'Use price.memo',
    'Use <Trans>',
    'Use memoize ()',
    'Edit .gitignore',
    'Edit the Dockerfile.',
    'Edit config/Makefile',
    'Call price::format',
    'Call cache["invalidate"]()',
    "Read cache?.['stale']",
    'Read list[0]["stale"]',
    'Read list[0].stale',
    'Call response["json"]()',
    'Call price->format',
    'Call price#format',
  ])
    assert.equal(checkAntiSteering(original, steering).status, 'rejected', steering);
});
