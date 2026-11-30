#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function normalizeLoopbackUrl(value) {
  const parsed = new URL(value);
  const path = parsed.pathname.replace(/\/+$/, '') || '/ws';
  return `${parsed.protocol}//${parsed.host}${path}`;
}

export function assertPasswordSessionIdentity(snapshot, expectedPort, expectedPrincipal) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Missing password session probe snapshot.');
  }
  const expectedUrl = `ws://127.0.0.1:${expectedPort}/ws`;
  if (!snapshot.gatewayUrl || normalizeLoopbackUrl(snapshot.gatewayUrl) !== expectedUrl) {
    throw new Error(
      `Expected Companion gateway URL ${expectedUrl}, got ${snapshot.gatewayUrl ?? 'unset'}.`,
    );
  }
  if (!snapshot.principalId || typeof snapshot.principalId !== 'string') {
    throw new Error('Expected Companion to report an authenticated principalId.');
  }
  if (expectedPrincipal && snapshot.principalId !== expectedPrincipal) {
    throw new Error(
      `Expected authenticated principal '${expectedPrincipal}', got '${snapshot.principalId}'.`,
    );
  }
  if (!snapshot.sessionId || typeof snapshot.sessionId !== 'string') {
    throw new Error('Expected Companion to hold an issued device sessionId.');
  }
  if (snapshot.activeOnGateway !== true) {
    throw new Error(`Session ${snapshot.sessionId} was not confirmed active on the gateway.`);
  }
  return {
    gatewayUrl: normalizeLoopbackUrl(snapshot.gatewayUrl),
    principalId: snapshot.principalId,
    sessionId: snapshot.sessionId,
    activeOnGateway: true,
  };
}

export function assertPasswordSessionIdentityMatch(before, after, expectedPort, expectedPrincipal) {
  const verifiedBefore = assertPasswordSessionIdentity(before, expectedPort, expectedPrincipal);
  const verifiedAfter = assertPasswordSessionIdentity(after, expectedPort, expectedPrincipal);
  if (verifiedAfter.gatewayUrl !== verifiedBefore.gatewayUrl) {
    throw new Error(
      `Gateway URL changed across relaunch (${verifiedBefore.gatewayUrl} -> ${verifiedAfter.gatewayUrl}).`,
    );
  }
  if (verifiedAfter.principalId !== verifiedBefore.principalId) {
    throw new Error(
      `Principal changed across relaunch (${verifiedBefore.principalId} -> ${verifiedAfter.principalId}).`,
    );
  }
  if (verifiedAfter.sessionId !== verifiedBefore.sessionId) {
    throw new Error(
      `Device sessionId changed across relaunch (${verifiedBefore.sessionId} -> ${verifiedAfter.sessionId}).`,
    );
  }
  return verifiedAfter;
}

function readLiveSnapshot() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const stdout = execFileSync(
    process.execPath,
    [
      resolve(scriptDir, 'cdp-eval.mjs'),
      '--file',
      resolve(scriptDir, 'probes/password-session-identity.js'),
    ],
    { encoding: 'utf8' },
  ).trim();
  return JSON.parse(stdout);
}

function parseCliArgs(argv) {
  const mode = argv[0];
  let port;
  let statePath;
  let principal;
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--port') port = Number(argv[++i]);
    else if (argv[i] === '--state') statePath = argv[++i];
    else if (argv[i] === '--principal') principal = argv[++i];
  }
  if (!['capture', 'verify'].includes(mode) || !Number.isInteger(port) || port <= 0 || !statePath) {
    throw new Error(
      'Usage: node scripts/agentic/verify-password-session-proof.mjs <capture|verify> --port <port> --state <file> [--principal <id>]',
    );
  }
  return { mode, port, statePath, principal };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { mode, port, statePath, principal } = parseCliArgs(process.argv.slice(2));
  const live = readLiveSnapshot();
  if (mode === 'capture') {
    const captured = assertPasswordSessionIdentity(live, port, principal);
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(captured, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ captured }));
  } else {
    const before = JSON.parse(readFileSync(statePath, 'utf8'));
    const verified = assertPasswordSessionIdentityMatch(before, live, port, principal);
    console.log(JSON.stringify({ verified }));
  }
}
