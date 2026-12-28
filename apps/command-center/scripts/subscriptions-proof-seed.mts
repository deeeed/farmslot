// Seeds the private gateway of prove-subscriptions.mjs before it boots: three months of closed
// chats, most of them paid by one Antigravity account. Run in the gateway's environment.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { SessionAnalyticsRecord } from '@farmslot/protocol';

import { accountRefFor } from '../../../services/gateway/src/runners/account-refs.js';
import {
  appendAnalyticsRecord,
  analyticsDir,
} from '../../../services/gateway/src/runs/analytics-sink.js';
import { usageFromSlices, usageSlice } from '../../../services/gateway/src/runs/analytics-usage.js';

const output = process.argv[2]!;
if (!analyticsDir().startsWith(`${path.dirname(output)}${path.sep}`))
  throw new Error(`Refusing to write analytics outside the proof: ${analyticsDir()}`);
mkdirSync(analyticsDir(), { recursive: true });

const ref = accountRefFor(process.env.SUBSCRIPTIONS_PROOF_IDENTITY!);
const DAYS = [0.1, 2, 5, 12, 25, 40, 60, 80, 120];
for (const [index, days] of DAYS.entries())
  for (const accountRef of [ref, null]) {
    const ts = new Date(Date.now() - days * 86_400_000).toISOString();
    const slice = usageSlice({
      tokens: {
        inputTokens: 40_000 * (index + 1),
        outputTokens: 9_000,
        cacheReadTokens: accountRef ? 160_000 * (index + 1) : 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: (accountRef ? 200_000 : 40_000) * (index + 1) + 9_000,
      },
      model: 'gemini-3-pro',
      provider: 'google',
      billing: 'subscription',
      seat: null,
      role: 'chat',
      recordedCostUsd: accountRef ? 1.25 * (index + 1) : 0.5,
      at: ts,
    });
    const record: SessionAnalyticsRecord = {
      schemaVersion: 3,
      kind: 'session',
      ts,
      sessionId: `proof-${index}-${accountRef ? 'named' : 'older'}`,
      source: 'chat',
      project: 'subscriptions-proof',
      host: 'proof',
      runner: 'antigravity',
      model: 'gemini-3-pro',
      title: null,
      usage: usageFromSlices([{ ...slice, ...(accountRef ? { accountRef } : {}) }], 0)!,
    };
    await appendAnalyticsRecord(record);
  }
writeFileSync(output, JSON.stringify({ ref, analytics: analyticsDir() }));
process.exit(0);
