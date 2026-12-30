// egress-probe.ts: can this host reach the internet? One bounded DNS + TCP + TLS handshake per
// target, sending no request and no credentials, so a dead VPN or DNS shows before work is sent.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { connect as netConnect, isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { connect as tlsConnect } from 'node:tls';

import type { NodeEgressHealth, NodeEgressTarget } from '../contracts/slots.js';

const DEFAULT_TARGETS = ['github.com:443', 'api.anthropic.com:443'];
/** A hung system lookup holds a libuv thread until it returns, so few targets are allowed. */
const MAX_TARGETS = 3;
const TIMEOUT_MS = 5_000;
/** Every target must fail twice, this far apart, before a host counts as down. */
const CONFIRM_DELAY_MS = 2_000;
const CADENCE_MS = 60_000;

/** Dot-separated labels, none of them empty; a name that cannot resolve would read as an outage. */
const TARGET = /^((?:[\w-]+\.)*[\w-]+\.?)(?::(\d{1,5}))?$/;

function parseTarget(target: string): { host: string; port: number } | undefined {
  const match = TARGET.exec(target);
  const port = Number(match?.[2] ?? 443);
  return match && port > 0 && port < 65_536 ? { host: match[1], port } : undefined;
}

/**
 * `FARMSLOT_EGRESS_TARGETS` (host[:port], comma-separated), or the defaults. A malformed entry is
 * left out: a typo is not an outage.
 */
export function egressTargets(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (env.FARMSLOT_EGRESS_TARGETS ?? '')
    .split(',')
    .map((target) => target.trim())
    .filter((target) => parseTarget(target));
  return (configured.length ? configured : DEFAULT_TARGETS).slice(0, MAX_TARGETS);
}

/** `FARMSLOT_EGRESS_CANARY=0` turns the probe off; test processes run it only on `1`. */
export function egressCanaryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const setting = env.FARMSLOT_EGRESS_CANARY?.trim();
  return setting === '1' || (setting !== '0' && !env.NODE_TEST_CONTEXT);
}

type LookupWaiter = (error: Error | null, addresses: LookupAddress[]) => void;
const pendingLookups = new Map<string, Set<LookupWaiter>>();

/**
 * getaddrinfo, as workers use it. It cannot be cancelled, so a hung one is shared, not repeated;
 * the returned function drops this waiter from it.
 */
function resolveHost(host: string, waiter: LookupWaiter): () => void {
  const pending = pendingLookups.get(host);
  const waiters = pending ?? new Set<LookupWaiter>();
  waiters.add(waiter);
  if (!pending) {
    pendingLookups.set(host, waiters);
    dnsLookup(host, { all: true }, (error, addresses) => {
      pendingLookups.delete(host);
      for (const waiting of waiters) waiting(error, addresses);
    });
  }
  return () => waiters.delete(waiter);
}

/** Probe one `host[:port]`. Never rejects; a failure carries only the stage and an error code. */
export function probeEgressTarget(
  target: string,
  timeoutMs = TIMEOUT_MS,
): Promise<NodeEgressTarget> {
  const parsed = parseTarget(target);
  if (!parsed) return Promise.resolve({ target, ok: false, stage: 'dns', error: 'INVALID_TARGET' });
  const { host, port } = parsed;
  return new Promise((resolve) => {
    let stage: NonNullable<NodeEgressTarget['stage']> = 'dns';
    let close: () => void = () => {};
    let settled = false;
    const settle = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      close();
      resolve(error ? { target, ok: false, stage, error } : { target, ok: true });
    };
    const fail = (error: NodeJS.ErrnoException) => settle(error.code ?? 'ERROR');
    const timer = setTimeout(() => settle('TIMEOUT'), timeoutMs);
    close = resolveHost(host, (error, addresses) => {
      if (error) return fail(error);
      stage = 'connect';
      const socket = netConnect({
        host,
        port,
        lookup: (_host, options, callback) =>
          options.all
            ? callback(null, addresses)
            : callback(null, addresses[0].address, addresses[0].family),
        // The default 250 ms per address fails a healthy but distant VPN exit.
        autoSelectFamilyAttemptTimeout: 1_500,
      });
      close = () => socket.destroy();
      socket.on('error', fail);
      socket.once('connect', () => {
        stage = 'tls';
        const tls = tlsConnect({
          socket,
          ...(isIP(host) ? {} : { servername: host }),
          // Reachability only: nothing is sent, and a node may sit behind a TLS-inspecting proxy.
          rejectUnauthorized: false,
        });
        close = () => tls.destroy();
        tls.on('error', fail);
        tls.once('secureConnect', () => settle());
        tls.once('close', () => settle('CLOSED'));
      });
    });
  });
}

/** One round over every target; an all-failed round is repeated once so a blip is not an outage. */
export async function checkEgress(
  targets: readonly string[] = egressTargets(),
  options: { timeoutMs?: number; confirmDelayMs?: number } = {},
): Promise<NodeEgressHealth> {
  const round = () =>
    Promise.all(targets.map((target) => probeEgressTarget(target, options.timeoutMs)));
  let results = await round();
  if (!results.some(({ ok }) => ok)) {
    await delay(options.confirmDelayMs ?? CONFIRM_DELAY_MS);
    results = await round();
  }
  const reachable = results.filter(({ ok }) => ok).length;
  return {
    status: reachable === results.length ? 'ok' : reachable > 0 ? 'degraded' : 'down',
    targets: results,
    checkedAt: new Date().toISOString(),
  };
}

let latest: NodeEgressHealth | undefined;
let refreshing = false;
let startedAt = 0;

/**
 * The last finished check; undefined before the first one or with the canary off. Never waits:
 * a due check runs behind the metrics sample, once a minute, or every sample while unhealthy.
 */
export function readEgressHealth(): NodeEgressHealth | undefined {
  if (!egressCanaryEnabled()) return undefined;
  if (!refreshing && (latest?.status !== 'ok' || Date.now() - startedAt >= CADENCE_MS)) {
    refreshing = true;
    startedAt = Date.now();
    void checkEgress()
      .then((health) => {
        latest = health;
      })
      .finally(() => {
        refreshing = false;
      });
  }
  return latest;
}
