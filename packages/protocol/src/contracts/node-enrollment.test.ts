import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isNodeEnrollmentCreateParams,
  isNodeEnrollmentRedeemParams,
  parseNodeEnrollmentGrant,
} from './node-enrollment.js';

const create = (extra: object) => ({ gatewayUrl: 'wss://farm.example', label: 'mbp', ...extra });

test('a member submits a label and checkouts, never pool fields', () => {
  assert.ok(isNodeEnrollmentCreateParams(create({})));
  assert.ok(
    isNodeEnrollmentCreateParams(create({ checkouts: [{ project: 'app', path: '~/app' }] })),
  );
  assert.ok(!isNodeEnrollmentCreateParams(create({ dispatch_cmd: 'x' })));
  assert.ok(!isNodeEnrollmentCreateParams(create({ label: 'Not A Label' })));
  assert.ok(
    !isNodeEnrollmentCreateParams(
      create({ checkouts: [{ project: 'app', path: '/a', hook: 'x' }] }),
    ),
  );
});

test('a checkout path cannot carry shell syntax or climb', () => {
  for (const path of ['/a;id', '/a b', '/$(id)', '~root/a', '/a/../b', 'a/b', "/a'b"])
    assert.ok(
      !isNodeEnrollmentCreateParams(create({ checkouts: [{ project: 'app', path }] })),
      path,
    );
});

test('redeeming needs a home folder that is safe in a path', () => {
  const params = { code: 'c', os: 'linux' };
  assert.ok(isNodeEnrollmentRedeemParams({ ...params, homeDir: '/home/sam' }));
  for (const homeDir of [undefined, '', '~/x', '/home/$(id)', '/home/../x', '/Users/Sam Smith'])
    assert.ok(!isNodeEnrollmentRedeemParams({ ...params, homeDir }), String(homeDir));
});

test('a grant with any field missing is refused', () => {
  const grant = { machine: 'sam-mbp', credential: 's', ownerPrincipalId: 'gh-1', nodeLink: true };
  assert.deepEqual(parseNodeEnrollmentGrant(grant), grant);
  for (const field of Object.keys(grant))
    assert.equal(parseNodeEnrollmentGrant({ ...grant, [field]: undefined }), null, field);
});
