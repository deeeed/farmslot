import type { NativeContextFillMetrics } from '../client-cache/index.js';
import { formatBytes } from '../format.js';
import type { NativeSessionInfo } from '../rpc/native-session.js';

import {
  formatNativeSessionHealthUsd,
  isQuietNativeSessionHealthWarning,
  NATIVE_SESSION_LOG_COST,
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

/**
 * How the surface delivers the brief, so the copy names exactly what its button does:
 * - `draft`: opens a fresh session launcher with the brief already as its first message.
 * - `copy-and-launch`: copies the brief, then opens a fresh session launcher to paste it into.
 * - `copy`: only copies the brief; no launcher is available here.
 */
export type NativeSessionHandoverDelivery = 'draft' | 'copy-and-launch' | 'copy';

export interface NativeSessionHealthExplainOptions {
  handover?: NativeSessionHandoverDelivery;
  now?: number;
}

const HANDOVER_DELIVERY: Record<NativeSessionHandoverDelivery, string> = {
  draft:
    'Opens a fresh session launcher in the same workspace with the brief as its first message, ready to edit and send.',
  'copy-and-launch':
    'Copies the brief to the clipboard and opens a fresh session launcher in the same workspace. Paste it as the first message.',
  copy: 'Copies the brief to the clipboard. Start a fresh session in the same workspace and paste it as the first message.',
};

function whatHandoverDoes(delivery: NativeSessionHandoverDelivery): string[] {
  return [
    'Builds a short handover brief: the workspace and runner, the original task when it is known, and how to read this session’s history.',
    HANDOVER_DELIVERY[delivery],
    'This session stays open and keeps running. Nothing is stopped, closed or deleted.',
    'Child lanes, the session name or alias, and active watches stay with this session. They do not move to the new one.',
  ];
}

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
          ? `Compaction keeps prompt context lean. ${NATIVE_SESSION_LOG_COST}`
          : NATIVE_SESSION_LOG_COST
      } A fresh session starts a new log.`;
    case 'age':
      return `The session has run for ${formatAge(entry.value)} ${thresholdNote(entry, `${entry.threshold}h`)}. ${
        lean
          ? 'Compaction keeps prompt context lean; its log keeps growing on disk until you start a fresh session.'
          : 'Its log keeps growing on disk until you start a fresh session.'
      }`;
    case 'cost':
      return `This session has spent ${formatNativeSessionHealthUsd(entry.value)} ${thresholdNote(entry, formatNativeSessionHealthUsd(entry.threshold))}. ${
        lean
          ? 'Compaction keeps each turn’s prompt small, so this mostly reflects how long the session has run.'
          : 'Spend is cumulative; a fresh session starts a new count.'
      }`;
  }
}

/** Headlines name the signal that fired, so spend or age alone never reads as a large session. */
const CRITICAL_HEADLINE: Record<NativeSessionHealthSignalKind, string> = {
  context: 'Context is nearly full. Start a fresh session soon.',
  journal: 'The session log is very large. The session still works normally.',
  cost: 'This session has spent a lot. Consider a fresh one.',
  age: 'This session has run for a long time. Consider a fresh one.',
};
const WARN_HEADLINE: Record<NativeSessionHealthSignalKind, string> = {
  context: 'Context is filling up.',
  journal: 'The session log is growing.',
  cost: 'Spend is adding up.',
  age: 'This session has been running a long time.',
};

function headline(
  evaluation: NativeSessionHealthEvaluation,
  session: ExplainSession,
  quiet: boolean,
  contextMeasured: boolean,
): string {
  const primary = evaluation.signals[0]?.kind;
  if (evaluation.tone === 'critical') {
    if (nativeSessionHealthAction(evaluation, session) === 'compact')
      return 'Context is nearly full. Compact it now.';
    return CRITICAL_HEADLINE[primary ?? 'journal'];
  }
  if (quiet)
    return contextMeasured
      ? 'Long-running session. Prompt context is still healthy.'
      : 'Long-running session. This runner compacts its prompt context.';
  return evaluation.signals.some((entry) => entry.kind === 'context')
    ? 'Context is filling up.'
    : WARN_HEADLINE[primary ?? 'journal'];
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
  options: NativeSessionHealthExplainOptions = {},
): NativeSessionHealthExplanation {
  const { handover = 'copy', now = Date.now() } = options;
  const quiet = isQuietNativeSessionHealthWarning(evaluation, session);
  const lean = nativeSessionHealthContextIsLean(evaluation, session);
  const compacts = session.capabilities.contextCompaction === true;
  const fillPercent = contextFill?.fillPercent;
  const contextMeasured = fillPercent !== undefined && Number.isFinite(fillPercent);
  return {
    headline:
      evaluation.tone === 'ok'
        ? 'Session is healthy.'
        : headline(evaluation, session, quiet, contextMeasured),
    urgency:
      evaluation.tone === 'critical'
        ? // A very large log alone is information: the session still works normally.
          evaluation.signals.every((entry) => entry.tone !== 'critical' || entry.kind === 'journal')
          ? 'recommended'
          : 'urgent'
        : quiet || evaluation.tone === 'ok'
          ? 'optional'
          : 'recommended',
    metrics: metrics(evaluation, session, fillPercent, now),
    whyTriggered: evaluation.signals.map((entry) => whyLine(entry, compacts, lean)),
    whatHandoverDoes: whatHandoverDoes(handover),
  };
}
