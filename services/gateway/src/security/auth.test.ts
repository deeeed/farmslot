import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  authenticateGatewayClient,
  authorizeHttpRequest,
  createGatewayAuthRuntime,
  GatewayAuthRateLimiter,
  initializeGatewayIdentity,
  requestProtectsPassword,
  resolveGatewayAuth,
  resolveRequestIp,
} from './auth.js';

const homes: string[] = [];
try {
  const untouchedHome = mkdtempSync(join(tmpdir(), 'farmslot-auth-env-'));
  homes.push(untouchedHome);
  assert.equal(
    resolveGatewayAuth({ FARMSLOT_HOME: untouchedHome, FARMSLOT_GATEWAY_TOKEN: 'abc' }).mode,
    'none',
  );
  assert.equal(
    resolveGatewayAuth({ FARMSLOT_HOME: untouchedHome, FARMSLOT_GATEWAY_PASSWORD: 'pw' }).mode,
    'none',
  );
  const { runtime, secret } = createInitializedRuntime({});
  assert.equal(
    (
      await authenticateGatewayClient({
        runtime,
        connectParams: { clientKind: 'ui', token: 'wrong' },
        clientIp: '1.2.3.4',
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await authenticateGatewayClient({
        runtime,
        connectParams: { clientKind: 'ui', token: secret },
        clientIp: '1.2.3.4',
      })
    ).ok,
    true,
  );

  const limited = {
    ...runtime,
    limiter: new GatewayAuthRateLimiter(1, 60_000),
  };
  await authenticateGatewayClient({
    runtime: limited,
    connectParams: { clientKind: 'ui', token: 'bad' },
    clientIp: '5.6.7.8',
  });
  const rateLimited = await authenticateGatewayClient({
    runtime: limited,
    connectParams: { clientKind: 'ui', token: 'bad' },
    clientIp: '5.6.7.8',
  });
  assert.equal(rateLimited.rateLimited, true);

  // A valid credential refused by `admit` counts as a failure and clears none.
  const admitLimited = { ...runtime, limiter: new GatewayAuthRateLimiter(2, 60_000) };
  const refusedByAdmit = () =>
    authenticateGatewayClient({
      runtime: admitLimited,
      connectParams: { clientKind: 'ui', token: secret },
      clientIp: '7.7.7.7',
      admit: () => Promise.reject(new Error('refused here')),
    });
  await assert.rejects(refusedByAdmit(), /refused here/);
  await assert.rejects(refusedByAdmit(), /refused here/);
  assert.equal((await refusedByAdmit()).rateLimited, true);

  // Attempts still verifying count against the limit: of three concurrent bad tokens, only the
  // first is admitted.
  const concurrentLimited = { ...runtime, limiter: new GatewayAuthRateLimiter(1, 60_000) };
  const concurrent = await Promise.all(
    Array.from({ length: 3 }, () =>
      authenticateGatewayClient({
        runtime: concurrentLimited,
        connectParams: { clientKind: 'ui', token: 'bad' },
        clientIp: '9.9.9.9',
      }),
    ),
  );
  assert.deepEqual(
    concurrent.map((result) => result.rateLimited === true),
    [false, true, true],
  );

  // Loopback clients bypass the rate limiter: a valid token authenticates even after a
  // prior failure that would lock out a remote IP (max=1). Covers the mapped IPv6 form.
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const loopbackLimited = { ...runtime, limiter: new GatewayAuthRateLimiter(1, 60_000) };
    await authenticateGatewayClient({
      runtime: loopbackLimited,
      connectParams: { clientKind: 'ui', token: 'bad' },
      clientIp: ip,
    });
    const loopbackOk = await authenticateGatewayClient({
      runtime: loopbackLimited,
      connectParams: { clientKind: 'ui', token: secret },
      clientIp: ip,
    });
    assert.equal(
      loopbackOk.ok,
      true,
      `loopback ${ip} should auth with a valid token despite prior failure`,
    );
    assert.notEqual(loopbackOk.rateLimited, true, `loopback ${ip} should not be rate-limited`);
  }

  // With proxy headers trusted, clientIp comes from X-Forwarded-For — a forged loopback
  // IP must NOT be exempt, so brute-force protection stays on for remote callers.
  const { runtime: proxyRuntime, secret: proxySecret } = createInitializedRuntime({
    FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1',
  });
  const proxyLimited = { ...proxyRuntime, limiter: new GatewayAuthRateLimiter(1, 60_000) };
  await authenticateGatewayClient({
    runtime: proxyLimited,
    connectParams: { clientKind: 'ui', token: 'bad' },
    clientIp: '127.0.0.1',
  });
  const forged = await authenticateGatewayClient({
    runtime: proxyLimited,
    connectParams: { clientKind: 'ui', token: proxySecret },
    clientIp: '127.0.0.1',
  });
  assert.equal(
    forged.rateLimited,
    true,
    'forged loopback under proxy trust must stay rate-limited',
  );

  const { runtime: cookieRuntime, secret: cookieSecret } = createInitializedRuntime({});
  const cookieResponse = createFakeResponse();
  const cookieAuthorized = await authorizeHttpRequest({
    runtime: cookieRuntime,
    req: createFakeRequest({
      cookie: `other=value; farmslot_gateway_credential=${cookieSecret}`,
      remoteAddress: '127.0.0.1',
    }),
    res: cookieResponse,
    resource: 'run-artifact',
  });
  assert.equal(cookieAuthorized, true);
  assert.equal(cookieResponse.statusCode, undefined);

  const encodedCookieResponse = createFakeResponse();
  const encodedCookieAuthorized = await authorizeHttpRequest({
    runtime: cookieRuntime,
    req: createFakeRequest({
      cookie: `farmslot_gateway_credential=${encodeURIComponent(cookieSecret)}`,
      remoteAddress: '127.0.0.1',
    }),
    res: encodedCookieResponse,
    resource: 'run-artifact',
  });
  assert.equal(encodedCookieAuthorized, true);

  const queryTokenResponse = createFakeResponse();
  const queryTokenAuthorized = await authorizeHttpRequest({
    runtime: cookieRuntime,
    req: createFakeRequest({
      url: `/api/run-artifact?runId=run-1&path=artifacts%2Fafter.png&token=${encodeURIComponent(cookieSecret)}`,
      remoteAddress: '127.0.0.1',
    }),
    res: queryTokenResponse,
    resource: 'run-artifact',
  });
  assert.equal(queryTokenAuthorized, true);

  const operator = cookieRuntime.writer.createPrincipal(
    { type: 'service', displayName: 'http-operator' },
    [{ role: 'operator', scope: { kind: 'global' } }],
  );
  const operatorIssue = cookieRuntime.writer.issueCredential(operator.id, 'http-operator');
  const operatorResponse = createFakeResponse();
  assert.equal(
    await authorizeHttpRequest({
      runtime: cookieRuntime,
      req: createFakeRequest({
        cookie: `farmslot_gateway_credential=${operatorIssue.secret}`,
        remoteAddress: '127.0.0.1',
      }),
      res: operatorResponse,
      resource: 'run-artifact',
    }),
    true,
  );
  assert.equal(operatorResponse.statusCode, undefined);

  const operatorFileResponse = createFakeResponse();
  assert.equal(
    await authorizeHttpRequest({
      runtime: cookieRuntime,
      req: createFakeRequest({
        url: '/api/file?slotId=slot-1&path=.env.local-auth',
        cookie: `farmslot_gateway_credential=${operatorIssue.secret}`,
        remoteAddress: '127.0.0.1',
      }),
      res: operatorFileResponse,
      resource: 'file',
    }),
    false,
  );
  assert.equal(operatorFileResponse.statusCode, 403);

  const resolverFailureResponse = createFakeResponse();
  const isSoloMode = cookieRuntime.resolver.isSoloMode;
  const consoleError = console.error;
  let resolverFailureLog = '';
  cookieRuntime.resolver.isSoloMode = () => {
    throw new Error('credential store reload failed');
  };
  console.error = (...args: unknown[]) => {
    resolverFailureLog = args.map(String).join(' ');
  };
  try {
    assert.equal(
      await authorizeHttpRequest({
        runtime: cookieRuntime,
        req: createFakeRequest({
          cookie: `farmslot_gateway_credential=${cookieSecret}`,
          remoteAddress: '127.0.0.1',
        }),
        res: resolverFailureResponse,
        resource: 'run-artifact',
      }),
      false,
    );
  } finally {
    cookieRuntime.resolver.isSoloMode = isSoloMode;
    console.error = consoleError;
  }
  assert.equal(resolverFailureResponse.statusCode, 500);
  assert.equal(resolverFailureResponse.body, JSON.stringify({ error: 'Internal error' }));
  assert.doesNotMatch(resolverFailureResponse.body, /credential store reload failed/u);
  assert.match(resolverFailureLog, /credential store reload failed/u);

  const missingCookieResponse = createFakeResponse();
  const missingCookieAuthorized = await authorizeHttpRequest({
    runtime: cookieRuntime,
    req: createFakeRequest({ cookie: 'other=value', remoteAddress: '127.0.0.1' }),
    res: missingCookieResponse,
    resource: 'run-artifact',
  });
  assert.equal(missingCookieAuthorized, false);
  assert.equal(missingCookieResponse.statusCode, 401);

  const originalTrustProxyHeaders = process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;
  try {
    delete process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;
    assert.equal(
      resolveRequestIp(
        createFakeRequest({
          remoteAddress: '10.0.0.10',
          forwardedFor: '203.0.113.99, 10.0.0.1',
        }),
      ),
      '10.0.0.10',
    );

    process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS = '1';
    // Only a loopback reverse proxy peer may supply X-Forwarded-For, and only the rightmost
    // entry appended by that trusted hop is accepted; spoofed leftmost or non-IP values are ignored.
    assert.equal(
      resolveRequestIp(
        createFakeRequest({
          remoteAddress: '127.0.0.1',
          forwardedFor: '198.51.100.7, 203.0.113.99',
        }),
      ),
      '203.0.113.99',
    );
    assert.equal(
      resolveRequestIp(
        createFakeRequest({
          remoteAddress: '127.0.0.1',
          forwardedFor: '198.51.100.7, not-an-ip',
        }),
      ),
      '127.0.0.1',
    );
    assert.equal(
      resolveRequestIp(
        createFakeRequest({
          remoteAddress: '10.0.0.10',
          forwardedFor: '203.0.113.99, 10.0.0.1',
        }),
      ),
      '10.0.0.10',
    );

    // Explicitly configured non-loopback proxy peers (e.g. Docker bridge or ingress controller)
    // preserve per-client rate limits when FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS=1 is also set,
    // while password transport protection stays strictly loopback-only.
    const originalTrustedProxyPeers = process.env.FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS;
    try {
      process.env.FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS = '172.17.0.1, 10.0.0.2';
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '172.17.0.1',
            forwardedFor: '198.51.100.7, 203.0.113.10',
          }),
        ),
        '203.0.113.10',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '::ffff:172.17.0.1',
            forwardedFor: '203.0.113.11',
          }),
        ),
        '203.0.113.11',
      );
      // Unconfigured non-loopback peers remain ignored.
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '10.0.0.10',
            forwardedFor: '203.0.113.12',
          }),
        ),
        '10.0.0.10',
      );
      // Password transport remains strictly loopback-only for plaintext non-loopback proxies,
      // AND for allowlisted TLS proxies requires a protected client-facing forwarded scheme
      // (https/wss) rather than blindly accepting an HTTP client hop over upstream TLS.
      assert.equal(
        requestProtectsPassword(
          createFakeRequest({
            remoteAddress: '172.17.0.1',
            forwardedProto: 'https',
          }),
        ),
        false,
      );
      assert.equal(
        requestProtectsPassword(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
            forwardedProto: 'http',
          }),
        ),
        false,
      );
      assert.equal(
        requestProtectsPassword(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
          }),
        ),
        false,
      );
      assert.equal(
        requestProtectsPassword(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
            forwardedProto: 'https',
          }),
        ),
        true,
      );
      assert.equal(
        requestProtectsPassword(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
            forwarded: 'for=203.0.113.10;proto=https',
          }),
        ),
        true,
      );
      assert.equal(
        requestProtectsPassword(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '10.0.0.50',
          }),
        ),
        true,
      );
      // Per-client rate limiting stays isolated across clients behind a configured proxy peer.
      const proxiedLimited = { ...runtime, limiter: new GatewayAuthRateLimiter(1, 60_000) };
      const clientAReq = createFakeRequest({
        remoteAddress: '172.17.0.1',
        forwardedFor: '203.0.113.10',
      });
      const clientBReq = createFakeRequest({
        remoteAddress: '172.17.0.1',
        forwardedFor: '203.0.113.11',
      });
      await authenticateGatewayClient({
        runtime: proxiedLimited,
        connectParams: { clientKind: 'ui', token: 'bad' },
        clientIp: resolveRequestIp(clientAReq),
      });
      const clientALimited = await authenticateGatewayClient({
        runtime: proxiedLimited,
        connectParams: { clientKind: 'ui', token: secret },
        clientIp: resolveRequestIp(clientAReq),
      });
      assert.equal(clientALimited.rateLimited, true);
      const clientBAllowed = await authenticateGatewayClient({
        runtime: proxiedLimited,
        connectParams: { clientKind: 'ui', token: secret },
        clientIp: resolveRequestIp(clientBReq),
      });
      assert.equal(clientBAllowed.ok, true);

      // Same isolation for HTTP authorization behind the configured proxy peer.
      const { runtime: proxiedHttpRuntime, secret: proxiedHttpSecret } = createInitializedRuntime({
        FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1',
        FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS: '172.17.0.1',
      });
      const httpLimited = { ...proxiedHttpRuntime, limiter: new GatewayAuthRateLimiter(1, 60_000) };
      const resA1 = createFakeResponse();
      assert.equal(
        await authorizeHttpRequest({
          runtime: httpLimited,
          req: createFakeRequest({
            remoteAddress: '172.17.0.1',
            forwardedFor: '203.0.113.20',
            cookie: 'farmslot_gateway_credential=wrong',
          }),
          res: resA1,
          resource: 'run-artifact',
        }),
        false,
      );
      assert.equal(resA1.statusCode, 401);
      const resA2 = createFakeResponse();
      assert.equal(
        await authorizeHttpRequest({
          runtime: httpLimited,
          req: createFakeRequest({
            remoteAddress: '172.17.0.1',
            forwardedFor: '203.0.113.20',
            cookie: `farmslot_gateway_credential=${proxiedHttpSecret}`,
          }),
          res: resA2,
          resource: 'run-artifact',
        }),
        false,
      );
      assert.equal(resA2.statusCode, 429);
      const resB = createFakeResponse();
      assert.equal(
        await authorizeHttpRequest({
          runtime: httpLimited,
          req: createFakeRequest({
            remoteAddress: '172.17.0.1',
            forwardedFor: '203.0.113.21',
            cookie: `farmslot_gateway_credential=${proxiedHttpSecret}`,
          }),
          res: resB,
          resource: 'run-artifact',
        }),
        true,
      );

      // Allowlisted TLS/HTTPS proxies preserve per-client IP resolution and rate limits even over
      // direct backend TLS, while non-allowlisted direct TLS peers still ignore X-Forwarded-For.
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
            forwardedFor: '198.51.100.7, 203.0.113.30',
          }),
        ),
        '203.0.113.30',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '127.0.0.1',
            forwardedFor: '203.0.113.30',
          }),
        ),
        '127.0.0.1',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            encrypted: true,
            remoteAddress: '10.0.0.10',
            forwardedFor: '203.0.113.30',
          }),
        ),
        '10.0.0.10',
      );
      const tlsProxiedLimited = {
        ...proxiedHttpRuntime,
        limiter: new GatewayAuthRateLimiter(1, 60_000),
      };
      const tlsResA1 = createFakeResponse();
      assert.equal(
        await authorizeHttpRequest({
          runtime: tlsProxiedLimited,
          req: createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
            forwardedFor: '203.0.113.30',
            cookie: 'farmslot_gateway_credential=wrong',
          }),
          res: tlsResA1,
          resource: 'run-artifact',
        }),
        false,
      );
      assert.equal(tlsResA1.statusCode, 401);
      const tlsResA2 = createFakeResponse();
      assert.equal(
        await authorizeHttpRequest({
          runtime: tlsProxiedLimited,
          req: createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
            forwardedFor: '203.0.113.30',
            cookie: `farmslot_gateway_credential=${proxiedHttpSecret}`,
          }),
          res: tlsResA2,
          resource: 'run-artifact',
        }),
        false,
      );
      assert.equal(tlsResA2.statusCode, 429);
      const tlsResB = createFakeResponse();
      assert.equal(
        await authorizeHttpRequest({
          runtime: tlsProxiedLimited,
          req: createFakeRequest({
            encrypted: true,
            remoteAddress: '172.17.0.1',
            forwardedFor: '203.0.113.31',
            cookie: `farmslot_gateway_credential=${proxiedHttpSecret}`,
          }),
          res: tlsResB,
          resource: 'run-artifact',
        }),
        true,
      );

      // Expanded / uppercase IPv6 and expanded IPv4-mapped IPv6 entries in
      // FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS canonicalize to match Node's socket remoteAddress.
      process.env.FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS =
        '2001:0db8:0000:0000:0000:0000:0000:0001, [2001:DB8::2], 0:0:0:0:0:ffff:172.17.0.5';
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '2001:db8::1',
            forwardedFor: '198.51.100.7, 203.0.113.40',
          }),
        ),
        '203.0.113.40',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '2001:0db8:0:0:0:0:0:2',
            forwardedFor: '203.0.113.41',
          }),
        ),
        '203.0.113.41',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '172.17.0.5',
            forwardedFor: '203.0.113.42',
          }),
        ),
        '203.0.113.42',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '::ffff:ac11:0005',
            forwardedFor: '203.0.113.43',
          }),
        ),
        '203.0.113.43',
      );
      // Unlisted IPv6 peer remains ignored.
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '2001:db8::99',
            forwardedFor: '203.0.113.44',
          }),
        ),
        '2001:db8::99',
      );

      // Zone-qualified IPv6 entries (e.g. `fe80::1%en0`) in FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS
      // are ignored safely without throwing or breaking unrelated auth requests.
      process.env.FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS = 'fe80::1%en0, 2001:0db8::1';
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: 'fe80::1%en0',
            forwardedFor: '203.0.113.50',
          }),
        ),
        'fe80::1%en0',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: 'fe80::1',
            forwardedFor: '203.0.113.50',
          }),
        ),
        'fe80::1',
      );
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '2001:db8::1',
            forwardedFor: '203.0.113.51',
          }),
        ),
        '203.0.113.51',
      );
      const { runtime: zoneRuntime, secret: zoneSecret } = createInitializedRuntime({
        FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1',
        FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS: 'fe80::1%en0, 2001:0db8::1',
      });
      const zoneRes = createFakeResponse();
      assert.equal(
        await authorizeHttpRequest({
          runtime: zoneRuntime,
          req: createFakeRequest({
            remoteAddress: '10.0.0.50',
            forwardedFor: '203.0.113.52',
            cookie: `farmslot_gateway_credential=${zoneSecret}`,
          }),
          res: zoneRes,
          resource: 'run-artifact',
        }),
        true,
      );

      // Without FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS=1, FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS alone
      // must NOT trust X-Forwarded-For.
      delete process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;
      assert.equal(
        resolveRequestIp(
          createFakeRequest({
            remoteAddress: '172.17.0.1',
            forwardedFor: '203.0.113.10',
          }),
        ),
        '172.17.0.1',
      );
    } finally {
      if (originalTrustedProxyPeers === undefined) {
        delete process.env.FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS;
      } else {
        process.env.FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS = originalTrustedProxyPeers;
      }
    }
  } finally {
    if (originalTrustProxyHeaders === undefined) {
      delete process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;
    } else {
      process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS = originalTrustProxyHeaders;
    }
  }

  // Rate-limit release() only refunds the bucket/window it reserved and never subtracts from a
  // newer window created after the original window expired.
  {
    const realDateNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    try {
      const limiter = new GatewayAuthRateLimiter(2, 1000);
      const firstReservation = limiter.recordFailure('password:10.0.0.1');
      // Advance past the first window and exhaust a brand-new window for the same key.
      fakeNow += 2000;
      limiter.recordFailure('password:10.0.0.1');
      limiter.recordFailure('password:10.0.0.1');
      assert.equal(limiter.check('password:10.0.0.1')?.rateLimited, true);
      // Late release from the expired window must NOT decrement the active new window.
      limiter.release(firstReservation);
      assert.equal(
        limiter.check('password:10.0.0.1')?.rateLimited,
        true,
        'releasing an expired reservation must not refund attempts in a newer window',
      );
      // Releasing an active reservation in the current window DOES refund that attempt.
      const sameWindow = new GatewayAuthRateLimiter(2, 1000);
      const activeA = sameWindow.recordFailure('password:10.0.0.2');
      sameWindow.recordFailure('password:10.0.0.2');
      assert.equal(sameWindow.check('password:10.0.0.2')?.rateLimited, true);
      sameWindow.release(activeA);
      assert.equal(sameWindow.check('password:10.0.0.2'), null);
    } finally {
      Date.now = realDateNow;
    }
  }

  console.log('gateway auth tests passed');
} finally {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
}

function createInitializedRuntime(env: NodeJS.ProcessEnv) {
  const home = mkdtempSync(join(tmpdir(), 'farmslot-auth-test-'));
  homes.push(home);
  const runtime = createGatewayAuthRuntime({
    ...env,
    FARMSLOT_HOME: home,
    GATEWAY_HOST: '127.0.0.1',
  });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const admin = runtime.writer.createPrincipal(
    { type: 'service', displayName: 'test-automation' },
    [{ role: 'admin', scope: { kind: 'global' } }],
  );
  const issued = runtime.writer.issueCredential(admin.id, 'test-client');
  return { runtime, secret: issued.secret };
}

function createFakeRequest(params: {
  cookie?: string;
  encrypted?: boolean;
  forwarded?: string;
  forwardedFor?: string;
  forwardedProto?: string;
  remoteAddress?: string;
  url?: string;
}): IncomingMessage {
  return {
    url: params.url,
    headers: {
      ...(params.cookie ? { cookie: params.cookie } : {}),
      ...(params.forwarded ? { forwarded: params.forwarded } : {}),
      ...(params.forwardedFor ? { 'x-forwarded-for': params.forwardedFor } : {}),
      ...(params.forwardedProto ? { 'x-forwarded-proto': params.forwardedProto } : {}),
    },
    socket: {
      remoteAddress: params.remoteAddress ?? '127.0.0.1',
      ...(params.encrypted ? { encrypted: true } : {}),
    },
  } as IncomingMessage;
}

function createFakeResponse(): ServerResponse & { statusCode?: number; body?: string } {
  const response = {
    writeHead(statusCode: number) {
      response.statusCode = statusCode;
      return response;
    },
    end(body?: string) {
      response.body = body;
      return response;
    },
  } as ServerResponse & { statusCode?: number; body?: string };
  return response;
}
