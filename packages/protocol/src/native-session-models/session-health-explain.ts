import type { NativeContextFillMetrics } from '../client-cache/index.js';
import { formatBytes } from '../format.js';
import type { NativeSessionInfo } from '../rpc/native-session.js';

import {
  formatNativeSessionHealthUsd,
  isQuietNativeSessionHealthWarning,
  nativeSessionHealthAction,
  nativeSessionHealthContextIsLean,
  type NativeSessionHealthEvaluation,
  type NativeSessionHealthSignal,
  type NativeSessionHealthSignalKind,
  type NativeSessionHealthTone,
} from './session-health.js';

/** How strongly the explanation recommends acting now. */
export type NativeSessionHealthUrgency = 'optional' | 'recommended' | 'urgent';

/** One current reading for the details sheet, breached or not. */
export interface NativeSessionHealthMetric {
  kind: NativeSessionHealthSignalKind;
  label: string;
  value: string;
  tone: NativeSessionHealthTone;
}

/** Plain-English copy for the health details sheet, shared by Command Center and Companion. */
export interface NativeSessionHealthExplanation {
  headline: string;
  urgency: NativeSessionHealthUrgency;
  metrics: NativeSessionHealthMetric[];
  /** One sentence per breached signal, most severe first. */
  whyTriggered: string[];
  /** What the handover action does and, as importantly, what it leaves alone. */
  whatHandoverDoes: string[];
}

type ExplainSession = Pick<
  NativeSessionInfo,
  'capabilities' | 'journalBytes' | 'liveUsage' | 'startedAt'
>;

const WHAT_HANDOVER_DOES: readonly string[] = [
  'Copies a short handover brief: the original task, the workspace, and how to read this session’s history.',
  'Opens a fresh session launcher in the same workspace so the new session starts from the brief.',
  'This session stays open and keeps running. Nothing is stopped, closed or deleted.',
  'Child lanes, the session name or alias, and active watches stay with this session. They do not move to the new one.',
];

function formatSize(bytes: number): string {
  return formatBytes(bytes, { compactPrecision: true });
}

function formatAge(hours: number): string {
  return hours < 1 ? 'under 1h' : `${Math.floor(hours)}h`;
}

function thresholdNote(entry: NativeSessionHealthSignal, value: string): string {
  return `(${entry.tone === 'critical' ? 'critical' : 'warning'} at ${value})`;
}

function whyLine(entry: NativeSessionHealthSignal, compacts: boolean, lean: boolean): string {
  switch (entry.kind) {
    case 'context':
      return `Prompt context is ${Math.round(entry.value)}% full ${thresholdNote(entry, `${entry.threshold}%`)}. Every turn re-sends it, ${
        compacts
          ? 'and compacting summarizes it to free room.'
          : 'and this runner cannot compact it, so only a fresh session frees room.'
      }`;
    case 'journal':
      return `The session log is ${formatSize(entry.value)} ${thresholdNote(entry, formatSize(entry.threshold))}. ${
        lean
          ? 'Compaction keeps prompt context lean, but the append-only session log and host memory still grow until you start a fresh session.'
          : 'The log is append-only and the host holds more of it in memory every turn; only a fresh session resets it.'
      }${entry.tone === 'critical' ? ' At this size the host risks an out-of-memory crash.' : ''}`;
    case 'age':
      return `The session has run for ${formatAge(entry.value)} ${thresholdNote(entry, `${entry.threshold}h`)}. ${
        lean
          ? 'Compaction keeps prompt context lean, but a long-lived session keeps adding to its log and host memory until you start a fresh one.'
          : 'A long-lived session carries a long history, so turns get slower and cost more.'
      }`;
    case 'cost':
      return `This session has spent ${formatNativeSessionHealthUsd(entry.value)} ${thresholdNote(entry, formatNativeSessionHealthUsd(entry.threshold))}. ${
        lean
          ? 'Compaction keeps each turn’s prompt small, so this mostly reflects how long the session has run.'
          : 'A longer history makes every turn cost more.'
      }`;
  }
}

function headline(
  evaluation: NativeSessionHealthEvaluation,
  session: ExplainSession,
  quiet: boolean,
): string {
  if (evaluation.tone === 'critical')
    return nativeSessionHealthAction(evaluation, session) === 'compact'
      ? 'Context is nearly full. Compact it now.'
      : 'This session is too large. Start a fresh one soon.';
  if (quiet) return 'Long-running session. Prompt context is still healthy.';
  return evaluation.signals.some((entry) => entry.kind === 'context')
    ? 'Context is filling up.'
    : 'This session is growing.';
}

function metrics(
  evaluation: NativeSessionHealthEvaluation,
  session: ExplainSession,
  fillPercent: number | undefined,
  now: number,
): NativeSessionHealthMetric[] {
  const tone = (kind: NativeSessionHealthSignalKind): NativeSessionHealthTone =>
    evaluation.signals.find((entry) => entry.kind === kind)?.tone ?? 'ok';
  const started = session.startedAt ? Date.parse(session.startedAt) : Number.NaN;
  const cost = session.liveUsage?.costUsd;
  const rows: Array<NativeSessionHealthMetric | undefined> = [
    fillPercent !== undefined && Number.isFinite(fillPercent)
      ? {
          kind: 'context',
          label: 'Context',
          value: `${Math.round(fillPercent)}%`,
          tone: tone('context'),
        }
      : undefined,
    session.journalBytes !== undefined && Number.isFinite(session.journalBytes)
      ? {
          kind: 'journal',
          label: 'Session log',
          value: formatSize(session.journalBytes),
          tone: tone('journal'),
        }
      : undefined,
    Number.isFinite(started)
      ? {
          kind: 'age',
          label: 'Age',
          value: formatAge(Math.max(0, (now - started) / 3_600_000)),
          tone: tone('age'),
        }
      : undefined,
    typeof cost === 'number' && Number.isFinite(cost)
      ? {
          kind: 'cost',
          label: 'Spend',
          value: formatNativeSessionHealthUsd(cost),
          tone: tone('cost'),
        }
      : undefined,
  ];
  return rows.filter((row): row is NativeSessionHealthMetric => row !== undefined);
}

/**
 * Explain a health evaluation in plain English for the details sheet: what is breached and why it
 * matters for this runner, and what handing over does (non-destructive: this session keeps running).
 */
export function explainNativeSessionHealth(
  evaluation: NativeSessionHealthEvaluation,
  session: ExplainSession,
  contextFill?: Pick<NativeContextFillMetrics, 'fillPercent'> | null,
  now: number = Date.now(),
): NativeSessionHealthExplanation {
  const quiet = isQuietNativeSessionHealthWarning(evaluation, session);
  const lean = nativeSessionHealthContextIsLean(evaluation, session);
  const compacts = session.capabilities.contextCompaction === true;
  return {
    headline:
      evaluation.tone === 'ok' ? 'Session is healthy.' : headline(evaluation, session, quiet),
    urgency:
      evaluation.tone === 'critical'
        ? 'urgent'
        : quiet || evaluation.tone === 'ok'
          ? 'optional'
          : 'recommended',
    metrics: metrics(evaluation, session, contextFill?.fillPercent, now),
    whyTriggered: evaluation.signals.map((entry) => whyLine(entry, compacts, lean)),
    whatHandoverDoes: [...WHAT_HANDOVER_DOES],
  };
}
