/** Embedded statusline script installed for tmux runner observability snapshots. */
export const STATUSLINE_SCRIPT = `import fs from 'node:fs';
import path from 'node:path';

function pickModel(input) {
  return input?.model?.display_name || input?.model?.id || input?.model || '';
}

function pickContextPct(input) {
  const value = input?.context_window?.used_percentage ?? input?.context?.used_percentage;
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined;
}

function pickLiveUsage(input, runner, model, observedAt) {
  const costUsd = typeof input?.cost?.total_cost_usd === 'number' && Number.isFinite(input.cost.total_cost_usd) && input.cost.total_cost_usd >= 0
    ? input.cost.total_cost_usd
    : undefined;
  const inputTokens = typeof input?.context_window?.total_input_tokens === 'number' && Number.isFinite(input.context_window.total_input_tokens) && input.context_window.total_input_tokens >= 0
    ? input.context_window.total_input_tokens
    : undefined;
  const outputTokens = typeof input?.context_window?.total_output_tokens === 'number' && Number.isFinite(input.context_window.total_output_tokens) && input.context_window.total_output_tokens >= 0
    ? input.context_window.total_output_tokens
    : undefined;
  if (costUsd === undefined && inputTokens === undefined && outputTokens === undefined) return undefined;
  const sessionId = typeof input?.session_id === 'string' && input.session_id.trim() ? input.session_id.trim() : null;
  const totalTokens = inputTokens !== undefined || outputTokens !== undefined ? (inputTokens ?? 0) + (outputTokens ?? 0) : null;
  return {
    sessionKey: sessionId ? JSON.stringify([runner, sessionId]) : JSON.stringify([runner]),
    runner,
    runnerSessionId: sessionId,
    model: model || null,
    final: false,
    available: true,
    inputTokens: inputTokens ?? null,
    outputTokens: outputTokens ?? null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    totalTokens,
    turns: null,
    costUsd: costUsd !== undefined ? Number(costUsd.toFixed(10)) : null,
    costSource: costUsd !== undefined ? 'reported' : 'unavailable',
    observedAt: new Date(observedAt).toISOString(),
  };
}

try {
  const raw = fs.readFileSync(0, 'utf8');
  const input = raw.trim() ? JSON.parse(raw) : {};
  const observedAt = Date.now();
  const obsDir = process.env.FARMSLOT_OBS_DIR || path.join(process.cwd(), '.observability');
  fs.mkdirSync(obsDir, { recursive: true });
  const model = pickModel(input);
  const ctxPct = pickContextPct(input);
  const busy = typeof input?.busy === 'boolean' ? input.busy : undefined;
  const runner = process.env.FARMSLOT_RUNNER || 'claude';
  const liveUsage = pickLiveUsage(input, runner, model, observedAt);
  const record = {
    schemaVersion: 1,
    observedAt,
    timestamp: observedAt,
    mtime: observedAt,
    ...(busy !== undefined ? { busy } : {}),
    model: model || undefined,
    ctxPct,
    mode: input?.permission_mode,
    session_id: input?.session_id,
    cwd: input?.workspace?.current_dir || input?.cwd,
    tmuxPane: process.env.TMUX_PANE || undefined,
    slotId: process.env.FARMSLOT_SLOT_ID || undefined,
    runner,
    ...(liveUsage ? { liveUsage } : {}),
  };
  const target = path.join(obsDir, 'statusline.json');
  const tmp = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, target);
  const bits = ['fs', model, ctxPct === undefined ? undefined : 'ctx:' + ctxPct + '%'].filter(Boolean);
  process.stdout.write(bits.join(' · '));
} catch (error) {
  console.error('[farmslot-statusline] ' + (error?.message || String(error)));
  process.stdout.write('fs');
}
`;
