import { deriveRunLifecycleView, type FlowType, type RunStatus } from '@farmslot/protocol';
import { formatDuration as formatDurationShared } from '@farmslot/protocol/format';
import { flowColor as _flowColor, flowLabel as _flowLabel } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

export function runStatusColor(status: RunStatus | string): string {
  switch (status) {
    case 'created':
      return colors.textMuted;
    case 'grading':
    case 'writing-task':
    case 'slot-finding':
    case 'preparing':
    case 'dispatching':
      return '#3b82f6';
    case 'monitoring':
    case 'reviewing':
      return '#818cf8';
    case 'fixing':
    case 'review-failed':
    case 'reconciling': {
      const tone = deriveRunLifecycleView({ status }).tone;
      return {
        ok: colors.statusOk,
        fail: colors.statusFail,
        warn: colors.statusWarn,
        running: '#818cf8',
        muted: colors.textMuted,
      }[tone];
    }
    case 'completing':
    case 'ci-watching':
    case 'human-gating':
      return '#a78bfa';
    case 'done':
      return colors.statusOk;
    case 'failed':
      return colors.statusFail;
    case 'cancelled':
      return colors.statusWarn;
    case 'blocked':
    case 'paused':
      return colors.statusWarn;
    default:
      return colors.textMuted;
  }
}

export function formatDuration(ms?: number): string {
  return formatDurationShared(ms, { style: 'short', emptyFallback: '' });
}

export function formatElapsed(startedAt?: string, nowMs = Date.now()): string {
  if (!startedAt) return '';
  const ms = nowMs - new Date(startedAt).getTime();
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function flowLabel(flow: FlowType): string {
  return _flowLabel(flow);
}

export function flowColor(flow: FlowType): string {
  return _flowColor(flow);
}
