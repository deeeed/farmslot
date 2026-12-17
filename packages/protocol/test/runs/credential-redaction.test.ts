import assert from 'node:assert/strict';
import test from 'node:test';

import {
  redactCommandCredentials,
  REDACTED_CREDENTIAL,
  redactStepOutputCommands,
} from '../../src/runs/credential-redaction.js';

const redacted = (text: string) => redactCommandCredentials(text).text;

test('a URL password with a literal $ is redacted; a whole shell reference is kept', () => {
  // Pool values are single-quoted, so the shell never expands this `$`.
  assert.equal(
    redacted(`export DATABASE_URL='postgres://app:fixture$42salt@db/app'`),
    `export DATABASE_URL='postgres://app:${REDACTED_CREDENTIAL}@db/app'`,
  );
  assert.equal(
    redacted(`export DATABASE_URL='postgres://app:$DB_PASS@db/app'`),
    `export DATABASE_URL='postgres://app:${REDACTED_CREDENTIAL}@db/app'`,
  );
  for (const reference of [
    'export DATABASE_URL=postgres://app:$DB_PASS@db/app',
    'export DATABASE_URL="postgres://app:${DB_PASS}@db/app"',
  ])
    assert.equal(redacted(reference), reference);
});

test('an apostrophe in user info, written the way the pool quotes it, stays in the match', () => {
  // shellQuote writes ' inside a single-quoted value as '\\''.
  const quoted = (url: string) => `export DATABASE_URL='${url.replaceAll("'", "'\\''")}'`;
  assert.equal(
    redacted(quoted("postgres://app:Fixture'Pass42@db/app")),
    `export DATABASE_URL='postgres://app:${REDACTED_CREDENTIAL}@db/app'`,
  );
  assert.equal(
    redacted(quoted("postgres://o'neil:Fixture-Pass-42@db/app")),
    quoted(`postgres://o'neil:${REDACTED_CREDENTIAL}@db/app`),
  );
});

test('a URL password is read from the shell word, whatever its quoting', () => {
  const R = REDACTED_CREDENTIAL;
  const cases: Array<[string, string]> = [
    // A literal apostrophe inside double quotes.
    [
      `curl -fsS "https://probe:Fixture'Pass42@service.example/health"`,
      `curl -fsS "https://probe:${R}@service.example/health"`,
    ],
    // ANSI-C quoting and a backslash escape.
    [`psql $'postgres://app:Fixture\\'Pass42@db/app'`, `psql $'postgres://app:${R}@db/app'`],
    [`psql postgres://app:Fixture\\'Pass42@db/app`, `psql postgres://app:${R}@db/app`],
    // A password split across quoting keeps the line's quotes balanced.
    [`curl "https://u:Fix"'ture-Pass-42'"@h/x"`, `curl "https://u:${R}"''"@h/x"`],
    // An escaped `$` is literal text, not a reference.
    [`psql postgres://app:\\$DB_PASS@db/app`, `psql postgres://app:${R}@db/app`],
  ];
  for (const [line, expected] of cases) assert.equal(redacted(line), expected, line);
});

// User info allows ! $ & ' ( ) * + , ; = unencoded, and tickets and memory notes are prose.
test('a URL password in prose is redacted with shell operators and quotes in it', () => {
  const contexts: Array<[string, string]> = [
    ['DB is at ', ' for now'],
    ["it's ", ", don't share it"],
    ['say "', '"'],
    ['{"url":"', '"}'],
    ['(', ')'],
    ['', '; then restart'],
  ];
  const passwords = [
    'Fixture&Pass42',
    'Fixture;Pass42',
    'Fixture(Pass)42',
    "Fixture'Pass42",
    'a|b<c>d',
  ];
  for (const [before, after] of contexts)
    for (const password of passwords) {
      const text = `${before}postgres://app:${password}@db.example/app${after}`;
      const result = redactCommandCredentials(text);
      assert.equal(result.count, 1, text);
      assert.ok(!result.text.includes(password), text);
      assert.ok(result.text.startsWith(`${before}postgres://app:${REDACTED_CREDENTIAL}`), text);
      assert.ok(result.text.endsWith(`@db.example/app${after}`), text);
    }
});

test('a URL password pasted with a raw @ is redacted up to the last @', () => {
  assert.equal(
    redacted('DB is at postgres://app:Fixture@Pass@42@db.example/app for now'),
    `DB is at postgres://app:${REDACTED_CREDENTIAL}@db.example/app for now`,
  );
  assert.equal(
    redacted('redis://a:Fixture@1@one:6379,redis://b:Fixture@2@two:6379'),
    `redis://a:${REDACTED_CREDENTIAL}@one:6379,redis://b:${REDACTED_CREDENTIAL}@two:6379`,
  );
});

test('a failed hook command keeps no URL password', () => {
  const outputs: Record<string, unknown> = {
    failedCommand: `curl -fsS "https://probe:Fixture'Pass42@service.example/health" || exit 1`,
  };
  assert.equal(redactStepOutputCommands(outputs), 1);
  assert.equal(
    outputs.failedCommand,
    `curl -fsS "https://probe:${REDACTED_CREDENTIAL}@service.example/health" || exit 1`,
  );
});

test('an unquoted shell operator ends a URL in a command field', () => {
  const R = REDACTED_CREDENTIAL;
  const command = (line: string) => {
    const outputs: Record<string, unknown> = { failedCommand: line };
    redactStepOutputCommands(outputs);
    return outputs.failedCommand;
  };
  // The port, the operator and the assignment after it are no password.
  const kept = [
    'curl -fsS https://api.example.net:8443||ALERT_TO=ops@example.net ./notify-health-failure',
    'curl ${API_URL:-https://h.example:8443}||ALERT_TO=ops@b.example',
    ...['&&', ';', '&', '|', '>', '<'].map(
      (op) => `curl https://h.example:8443${op}A=ops@b.example`,
    ),
    '(curl https://h.example:8443)&A=ops@b.example',
  ];
  for (const line of kept) assert.equal(command(line), line);
  // Quoted, escaped, or inside `${...}`, operator characters stay part of the password.
  const passwords: Array<[string, string]> = [
    [
      `psql 'postgres://app:Fix||ture&42@db/app'||exit 1`,
      `psql 'postgres://app:${R}@db/app'||exit 1`,
    ],
    [`psql "postgres://app:Fix;ture@db/app";exit 1`, `psql "postgres://app:${R}@db/app";exit 1`],
    [`psql postgres://app:Fix\\&ture@db/app&&echo ok`, `psql postgres://app:${R}@db/app&&echo ok`],
    [
      'curl https://u:Fixture-42@h.example||A=ops@b.example',
      `curl https://u:${R}@h.example||A=ops@b.example`,
    ],
    [
      'psql ${DB_URL:-postgres://app:Fix&42@db/app}||exit 1',
      `psql \${DB_URL:-postgres://app:${R}@db/app}||exit 1`,
    ],
    [
      'psql ${A:-${B:-postgres://app:Fix||ture&42@db/app}}&&echo ok',
      `psql \${A:-${'$'}{B:-postgres://app:${R}@db/app}}&&echo ok`,
    ],
    [
      'psql ${DB_URL:-postgres://app:Fix\\}a&b@db/app}||exit 1',
      `psql \${DB_URL:-postgres://app:${R}@db/app}||exit 1`,
    ],
  ];
  for (const [line, expected] of passwords) assert.equal(command(line), expected);
});

test('a single-quoted credential assignment with a literal $ is redacted', () => {
  assert.equal(
    redacted(`export DB_PASSWORD='fixture$42saltvalue'`),
    `export DB_PASSWORD=${REDACTED_CREDENTIAL}`,
  );
  const reference = 'export DB_PASSWORD=$DB_PASSWORD_REF';
  assert.equal(redacted(reference), reference);
});

test('an @ after the authority is not user info', () => {
  for (const url of [
    'https://api.example.net:8443?email=ops@example.net',
    'https://api.example.net:8443#ops@example.net',
    'https://api.example.net:8443/users/ops@example.net',
  ]) {
    const line = `curl ${url} failed`;
    assert.deepEqual(redactCommandCredentials(line), { text: line, count: 0 });
  }
  assert.equal(
    redacted('https://ops:Fixture-Pass-42@api.example.net:8443?email=ops@example.net'),
    `https://ops:${REDACTED_CREDENTIAL}@api.example.net:8443?email=ops@example.net`,
  );
});
