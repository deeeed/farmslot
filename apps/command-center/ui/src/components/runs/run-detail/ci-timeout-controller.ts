import {
  buildRunResolveDecisionParams,
  Methods,
  type PRStatus,
  type PRStatusResult,
  type Run,
} from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { pendingCITimeoutDecision, readCiWatchOutputs } from '../run-detail-model.js';

import type { RunDetailHost } from './types.js';

export function maybeRefreshLiveTimeoutPrStatus(host: RunDetailHost): void {
  const run = host.run;
  if (!run?.prNumber || !pendingCITimeoutDecision(run)) {
    if (
      host.liveTimeoutPrStatus ||
      host.liveTimeoutPrStatusFailed ||
      host.liveTimeoutPrStatusRefreshing
    ) {
      host._liveTimeoutRequestSeq++;
    }
    host.liveTimeoutPrStatus = null;
    host.liveTimeoutPrStatusFailed = false;
    host.liveTimeoutPrStatusRefreshing = false;
    host._liveTimeoutKey = '';
    return;
  }

  const key = `${run.id}:${run.project}:${run.prNumber}`;
  if (key !== host._liveTimeoutKey) {
    host._liveTimeoutKey = key;
    host.liveTimeoutPrStatus = null;
    host.liveTimeoutPrStatusFailed = false;
    host._lastLiveTimeoutFetchAt = 0;
    host._liveTimeoutRequestSeq++;
  }

  if (host.liveTimeoutPrStatusRefreshing || host._connectionStale) return;
  if (Date.now() - host._lastLiveTimeoutFetchAt < 30_000) return;
  void fetchLiveTimeoutPrStatus(host, run);
}

async function fetchLiveTimeoutPrStatus(host: RunDetailHost, run: Run): Promise<void> {
  const current = host._captureView(run.id);
  if (!run.prNumber) return;
  const requestSeq = ++host._liveTimeoutRequestSeq;
  const key = `${run.id}:${run.project}:${run.prNumber}`;
  host.liveTimeoutPrStatusRefreshing = true;
  host.liveTimeoutPrStatusFailed = false;
  host._lastLiveTimeoutFetchAt = Date.now();
  try {
    const res = await gateway.request<PRStatusResult>(
      Methods.PR_STATUS,
      {
        pr: run.prNumber,
        project: run.project,
        force: true,
      },
      30_000,
    );
    if (!current() || requestSeq !== host._liveTimeoutRequestSeq || key !== host._liveTimeoutKey) {
      return;
    }
    host.liveTimeoutPrStatus = res.pr;
    void autoResolveRecoveredCITimeout(host, run, res.pr);
  } catch (err) {
    if (!current() || requestSeq !== host._liveTimeoutRequestSeq || key !== host._liveTimeoutKey) {
      return;
    }
    console.warn('Failed to refresh live CI status:', err);
    host.liveTimeoutPrStatusFailed = true;
  } finally {
    if (current() && requestSeq === host._liveTimeoutRequestSeq && key === host._liveTimeoutKey) {
      host.liveTimeoutPrStatusRefreshing = false;
    }
  }
}

async function autoResolveRecoveredCITimeout(
  host: RunDetailHost,
  run: Run,
  pr: PRStatus,
): Promise<void> {
  if (!host.detailQuery.ready || host.runId !== run.id) return;
  const decision = pendingCITimeoutDecision(run);
  if (!decision) return;
  if (host._autoResolvedTimeoutDecisionIds.has(decision.id)) return;
  const summary = pr.checkSummary;
  // Skipped checks count toward total but must not block auto-resolve.
  if (!(summary.total > 0 && summary.passed > 0 && summary.failed === 0 && summary.pending === 0)) {
    return;
  }

  host._autoResolvedTimeoutDecisionIds.add(decision.id);
  try {
    await gateway.request(
      Methods.RUN_RESOLVE_DECISION,
      buildRunResolveDecisionParams({
        runId: run.id,
        decision,
        actionId: 'continue',
      }),
      30_000,
    );
  } catch (err) {
    host._autoResolvedTimeoutDecisionIds.delete(decision.id);
    console.warn('Failed to auto-resolve recovered CI timeout:', err);
  }
}

export async function pokeCIWatch(host: RunDetailHost, runId: string): Promise<void> {
  if (!host.detailQuery.ready || host.runId !== runId) return;
  const ciStep = host.run?.steps.find((step) => step.name === 'ci-watch');
  const beforePoll = readCiWatchOutputs(ciStep?.outputs)?.pollCount;
  await host._ciPoke.poke(runId, typeof beforePoll === 'number' ? beforePoll : null);
}
