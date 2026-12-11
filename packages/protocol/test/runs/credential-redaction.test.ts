import assert from 'node:assert/strict';
import test from 'node:test';

import {
  redactCommandCredentials,
  REDACTED_CREDENTIAL,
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
