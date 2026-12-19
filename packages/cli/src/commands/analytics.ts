import type { Command } from 'commander';

import {
  ANALYTICS_WINDOWS,
  type AnalyticsBackfillResult,
  type AnalyticsQueryParams,
  type AnalyticsQueryResult,
} from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { isMachineMode } from '../envelope.js';
import { withProgress } from '../progress.js';

function fmtMs(ms: number | null): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

function formatQuery(r: AnalyticsQueryResult): string {
  const lines: string[] = [];
  lines.push(`Pipeline analytics — ${r.matchedRuns}/${r.scannedRuns} runs`);
  lines.push(`status: ${JSON.stringify(r.byStatus)}`);
  lines.push('');
  lines.push('bottleneck (p50 / p90 / max):');
  for (const b of r.bottleneck) {
    lines.push(
      `  ${b.step.padEnd(12)} n=${String(b.stats.n).padStart(4)}  ${fmtMs(b.stats.p50).padStart(8)} ${fmtMs(b.stats.p90).padStart(8)} ${fmtMs(b.stats.max).padStart(8)}`,
    );
  }
  lines.push('');
  lines.push(
    `wall p50=${fmtMs(r.wall.p50)} p90=${fmtMs(r.wall.p90)}   idle p50=${fmtMs(r.idle.p50)} p90=${fmtMs(r.idle.p90)}`,
  );
  lines.push(`failures by step: ${JSON.stringify(r.failureByStep)}`);
  lines.push(`failures by reason: ${JSON.stringify(r.failureByReason)}`);
  lines.push(`review loops: ${JSON.stringify(r.reviewLoops.distribution)}`);
  lines.push(`ci results: ${JSON.stringify(r.ci.resultBreakdown)}`);
  lines.push(`nudges: avg=${r.nudges.avg} zeroRate=${r.nudges.zeroRate}`);
  if (r.cost) {
    const t = r.cost.totals;
    // Unpriced usage is counted, never printed as $0.
    const value = (v: { valueUsd: number; unpricedReceipts: number }) =>
      v.valueUsd === 0 && v.unpricedReceipts
        ? 'unpriced'
        : `$${v.valueUsd.toFixed(2)}${v.unpricedReceipts ? '+' : ''}`;
    const unpricedMetered = r.cost.byModel
      .filter((m) => m.billing === 'metered')
      .reduce((sum, m) => sum + m.unpricedReceipts, 0);
    const billed =
      t.billedUsd === 0 && unpricedMetered
        ? 'unpriced'
        : `$${t.billedUsd.toFixed(2)}${unpricedMetered ? '+' : ''}`;
    lines.push('');
    lines.push(
      `cost: billed=${billed} value=${value(t)} tokens=${t.totalTokens} unpriced=${t.unpricedReceipts}/${t.receipts} runs=${r.cost.runs} sessions=${r.cost.sessions}`,
    );
    for (const p of r.cost.byProject.slice(0, 10))
      lines.push(`  ${p.project.padEnd(24)} value=${value(p)} billed=$${p.billedUsd.toFixed(2)}`);
  }
  return lines.join('\n');
}

export function registerAnalyticsCommand(program: Command): void {
  const analytics = program.command('analytics').description('Pipeline-ops analytics');

  analytics
    .command('backfill')
    .description('Seed the analytics sink from current terminal runs (idempotent)')
    .option('--enrich', 'Rewrite older-schema records for runs still in the store (adds cost)')
    .action(async (opts: { enrich?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      try {
        const result = await withProgress(
          'Backfilling analytics',
          () =>
            client.call<AnalyticsBackfillResult>(
              'analytics.backfill',
              opts.enrich ? { enrich: true } : {},
            ),
          !isMachineMode(output),
        );
        if (output.json) output.writeJson(result);
        else
          output.write(
            `scanned=${result.scanned} written=${result.written} skipped=${result.skipped}${
              result.enriched !== undefined ? ` enriched=${result.enriched}` : ''
            }`,
          );
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  analytics
    .command('query')
    .description('Query aggregated pipeline analytics')
    .option('--project <name>')
    .option('--host <name>')
    .option('--flow <type>')
    .option('--runner <name>')
    .option('--model <name>')
    .option('--since <iso>', 'Lower bound on record timestamp (inclusive)')
    .option('--until <iso>', 'Upper bound on record timestamp (exclusive)')
    .option('--window <window>', 'Relative window resolved by the gateway: 24h, 7d or 30d')
    .option('--cost', 'Include the cost and usage rollup')
    .action(async (opts: Record<string, string | boolean | undefined>, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const text = (key: string) => (typeof opts[key] === 'string' ? opts[key] : undefined);
      const window = ANALYTICS_WINDOWS.find((w) => w === opts.window);
      if (opts.window !== undefined && !window) {
        output.error('--window must be one of 24h, 7d, 30d');
        process.exit(1);
      }
      const params: AnalyticsQueryParams = {
        ...(text('project') ? { project: text('project') } : {}),
        ...(text('host') ? { host: text('host') } : {}),
        ...(text('flow') ? { flowType: text('flow') as AnalyticsQueryParams['flowType'] } : {}),
        ...(text('runner') ? { runner: text('runner') } : {}),
        ...(text('model') ? { model: text('model') } : {}),
        ...(text('since') ? { since: text('since') } : {}),
        ...(text('until') ? { until: text('until') } : {}),
        ...(window ? { window } : {}),
        ...(opts.cost ? { include: ['ops', 'cost'] } : {}),
      };
      try {
        const result = await withProgress(
          'Querying analytics',
          () => client.call<AnalyticsQueryResult>('analytics.query', params),
          !isMachineMode(output),
        );
        if (output.json) output.writeJson(result);
        else output.write(formatQuery(result));
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
