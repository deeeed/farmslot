import { isRunEvidenceVideoArtifact } from './runs/artifact-media.js';

export const INTERACTIVE_CARD_FENCE_TAG = 'farmslot-card';
export const INTERACTIVE_CARD_VERSION = 1 as const;

const MAX_CARD_JSON_CHARS = 32_768;
const MAX_VISUAL_CARD_JSON_CHARS = 262_144;
const MAX_ID_CHARS = 120;
const MAX_TITLE_CHARS = 200;
export const MAX_VISUAL_TITLE_CHARS = 160;
export const MAX_VISUAL_SUMMARY_CHARS = 400;
export const MAX_VISUAL_HTML_BYTES = 131_072;
export const MAX_PERSISTED_CHAT_ARTIFACTS = 30;
export const MAX_STANDALONE_HTML_ARTIFACT_BYTES = 2 * 1024 * 1024;
export const MIN_VISUAL_HEIGHT = 180;
export const MAX_VISUAL_HEIGHT = 900;
const MAX_DETAIL_CHARS = 1_000;
const MAX_SUBMIT_LABEL_CHARS = 60;
const MAX_QUESTIONS = 6;
const MAX_OPTIONS_PER_QUESTION = 12;
const MAX_PROMPT_CHARS = 400;
const MAX_OPTION_LABEL_CHARS = 160;
const MAX_OPTION_DESCRIPTION_CHARS = 400;
const MAX_BADGE_CHARS = 40;
const MAX_FIELD_CHARS = 160;
const MAX_TASK_CHARS = 500;
const MAX_LINKS = 6;
const MAX_DEVICE_PANES = 8;
const MAX_MEDIA_ITEMS = 12;
const MAX_ARTIFACT_PATH_CHARS = 500;
const MAX_DIFF_FILES = 20;
const MAX_DIFF_SNIPPET_CHARS = 2_000;
const MAX_DIFF_SNIPPET_LINES = 25;
const MAX_DIFF_STAT = 1_000_000;
const MAX_REVIEW_CLAIMS = 12;
const MAX_REVIEW_GATE_MEDIA = 4;
const MAX_REVIEW_GATE_ACTIONS = 4;
const MAX_CONFIRM_STEPS = 10;
const SAFE_VIEW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_DEVICE_PANE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_REPO_RE = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/;
const SAFE_BUNDLE_DIGEST_RE = /^(?:sha256:)?[a-f0-9]{64}$/i;
const SAFE_SHA256_RE = /^[a-f0-9]{64}$/i;
const SAFE_IMAGE_EXT_RE = /\.(png|jpg|jpeg|webp|gif|avif)$/i;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const CONFIRM_CANCEL_CONFLICT_RE =
  /^(?:cancel|abort|dismiss|reject|deny|no|stop|decline|skip)(?:\b|$)/i;
const CANCEL_CONFIRM_CONFLICT_RE =
  /^(?:confirm|approve|proceed|ok|okay|yes|accept|continue|apply|run|ship|merge|delete|prune)(?:\b|$)/i;

const RESERVED_RECORD_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

const ENVELOPE_KEYS = ['version', 'kind', 'id', 'title', 'detail', 'submitLabel', 'links'] as const;
const CHOICE_CARD_KEYS: ReadonlySet<string> = new Set([...ENVELOPE_KEYS, 'questions']);
const CHOICE_QUESTION_KEYS: ReadonlySet<string> = new Set([
  'id',
  'prompt',
  'multiSelect',
  'allowCustom',
  'options',
]);
const CHOICE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'id',
  'label',
  'description',
  'badge',
  'recommended',
]);
const DISPATCH_CARD_KEYS: ReadonlySet<string> = new Set([
  ...ENVELOPE_KEYS,
  'project',
  'task',
  'flow',
  'machine',
  'slot',
  'runner',
  'model',
  'effort',
  'allowDirectDispatch',
]);
const NAVIGATE_CARD_KEYS: ReadonlySet<string> = new Set(ENVELOPE_KEYS);
const MEDIA_CARD_KEYS: ReadonlySet<string> = new Set([...ENVELOPE_KEYS, 'items', 'openTarget']);
const MEDIA_ITEM_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'label',
  'caption',
  'runId',
  'artifactPath',
  'bundleDigest',
  'decisionId',
  'sha256',
]);
const DIFF_CARD_KEYS: ReadonlySet<string> = new Set([
  ...ENVELOPE_KEYS,
  'summary',
  'files',
  'openTarget',
]);
const DIFF_SUMMARY_KEYS: ReadonlySet<string> = new Set(['filesChanged', 'additions', 'deletions']);
const DIFF_FILE_KEYS: ReadonlySet<string> = new Set([
  'path',
  'additions',
  'deletions',
  'status',
  'snippet',
]);
const REVIEW_GATE_CARD_KEYS: ReadonlySet<string> = new Set([
  ...ENVELOPE_KEYS,
  'runId',
  'decisionId',
  'bundleDigest',
  'ticket',
  'costLabel',
  'statusBadge',
  'claims',
  'media',
  'openTarget',
  'actions',
]);
const REVIEW_CLAIM_KEYS: ReadonlySet<string> = new Set(['id', 'label', 'verdict']);
const REVIEW_GATE_ACTION_KEYS: ReadonlySet<string> = new Set([
  'id',
  'label',
  'description',
  'tone',
]);
const CONFIRM_CARD_KEYS: ReadonlySet<string> = new Set([
  ...ENVELOPE_KEYS,
  'severity',
  'steps',
  'confirmLabel',
  'cancelLabel',
  'allowEdit',
]);
const VISUAL_CARD_KEYS: ReadonlySet<string> = new Set([
  ...ENVELOPE_KEYS,
  'summary',
  'html',
  'height',
  'annotatable',
]);
const LINK_KEYS: ReadonlySet<string> = new Set(['label', 'description', 'target']);
const TARGET_KEYS_BY_VIEW: Readonly<Record<string, ReadonlySet<string>>> = {
  run: new Set(['view', 'runId', 'tab', 'decisionId', 'bundleDigest']),
  slot: new Set(['view', 'slotId', 'tab']),
  devices: new Set(['view', 'panes']),
  pr: new Set(['view', 'repo', 'number']),
  backlog: new Set(['view', 'itemId']),
  settings: new Set(['view']),
};

export type InteractiveCardRunTab = 'overview' | 'evidence' | 'timeline' | 'diff';
export type InteractiveCardSlotTab = 'overview' | 'terminal' | 'diff';

/** Strict discriminated union of safe, Farmslot-native navigation targets (never arbitrary raw URLs). */
export type InteractiveCardTarget =
  | {
      view: 'run';
      runId: string;
      tab?: InteractiveCardRunTab;
      decisionId?: string;
      bundleDigest?: string;
    }
  | { view: 'slot'; slotId: string; tab?: InteractiveCardSlotTab }
  | { view: 'devices'; panes?: string[] }
  | { view: 'pr'; repo?: string; number?: number }
  | { view: 'backlog'; itemId?: string }
  | { view: 'settings' };

export interface InteractiveCardLink {
  label: string;
  description?: string;
  target: InteractiveCardTarget;
}

export interface CompanionCardRoute {
  pathname: string;
  params?: Record<string, string>;
}

/** Canonical shared envelope for every `farmslot-card` proposal. */
export interface InteractiveCardEnvelope {
  version?: 1;
  kind: string;
  id?: string;
  title: string;
  detail?: string;
  submitLabel?: string;
  links?: InteractiveCardLink[];
}

export interface InteractiveChoiceOption {
  id?: string;
  label: string;
  description?: string;
  badge?: string;
  recommended?: boolean;
}

export interface InteractiveChoiceQuestion {
  id: string;
  prompt: string;
  multiSelect?: boolean;
  allowCustom?: boolean;
  options: InteractiveChoiceOption[];
}

export interface InteractiveChoiceCard extends InteractiveCardEnvelope {
  kind: 'choice';
  questions: InteractiveChoiceQuestion[];
}

export interface InteractiveDispatchCard extends InteractiveCardEnvelope {
  kind: 'dispatch';
  project?: string;
  task?: string;
  flow?: string;
  machine?: string;
  slot?: string;
  runner?: string;
  model?: string;
  effort?: string;
  allowDirectDispatch?: boolean;
}

export interface InteractiveNavigateCard extends InteractiveCardEnvelope {
  kind: 'navigate';
  links: InteractiveCardLink[];
}

export type InteractiveMediaKind = 'image' | 'video';

export interface InteractiveMediaItem {
  kind: InteractiveMediaKind;
  label: string;
  caption?: string;
  runId: string;
  artifactPath: string;
  bundleDigest?: string;
  decisionId?: string;
  sha256?: string;
}

export interface InteractiveMediaCard extends InteractiveCardEnvelope {
  kind: 'media';
  items: InteractiveMediaItem[];
  openTarget?: InteractiveCardTarget;
}

export type InteractiveDiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface InteractiveDiffSummary {
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface InteractiveDiffFile {
  path: string;
  additions: number;
  deletions: number;
  status?: InteractiveDiffFileStatus;
  snippet?: string;
}

export interface InteractiveDiffCard extends InteractiveCardEnvelope {
  kind: 'diff';
  summary: InteractiveDiffSummary;
  files: InteractiveDiffFile[];
  openTarget?: InteractiveCardTarget;
}

export type InteractiveReviewClaimVerdict = 'proven' | 'awaiting-review' | 'failed' | 'unverified';

export interface InteractiveReviewClaim {
  id: string;
  label: string;
  verdict: InteractiveReviewClaimVerdict;
}

export type InteractiveReviewGateActionTone = 'primary' | 'danger' | 'neutral';

export interface InteractiveReviewGateAction {
  id: string;
  label: string;
  description?: string;
  tone?: InteractiveReviewGateActionTone;
}

export interface InteractiveReviewGateCard extends InteractiveCardEnvelope {
  kind: 'review-gate';
  runId: string;
  decisionId?: string;
  bundleDigest?: string;
  ticket?: string;
  costLabel?: string;
  statusBadge?: string;
  claims?: InteractiveReviewClaim[];
  media?: InteractiveMediaItem[];
  openTarget?: InteractiveCardTarget;
  actions: InteractiveReviewGateAction[];
}

export type InteractiveConfirmSeverity = 'info' | 'warning' | 'destructive';

export interface InteractiveConfirmCard extends InteractiveCardEnvelope {
  kind: 'confirm';
  severity?: InteractiveConfirmSeverity;
  steps?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  allowEdit?: boolean;
}

export interface InteractiveVisualCard extends InteractiveCardEnvelope {
  kind: 'visual';
  summary?: string;
  html: string;
  height?: number;
  annotatable: boolean;
}

export type ChatArtifactKind = 'visual' | 'html';

export type ChatArtifactSourceKind = 'chat-visual' | 'run-report' | 'registered-html';

/** Lightweight metadata returned by `copilot.artifacts.list`; never exposes raw host filesystem paths. */
export interface PersistedChatArtifactSummary {
  id: string;
  kind: ChatArtifactKind;
  title: string;
  summary?: string;
  createdAt: string;
  updatedAt: string;
  byteLength: number;
  sourceKind: ChatArtifactSourceKind;
  sessionId?: string;
  entryKey?: number;
  cardIndex?: number;
  cardId?: string;
  runId?: string;
  /** Safe relative artifact path inside a retained run bundle (e.g. `artifacts/report.html`). */
  reportPath?: string;
  bundleDigest?: string;
  annotatable?: boolean;
  height?: number;
  /** Authenticated read-only gateway HTTP path (`/api/copilot-artifact?id=<opaque-id>`). */
  httpPath: string;
}

/** Full persisted artifact payload returned by `copilot.artifacts.get`. */
export interface PersistedChatArtifactRecord extends PersistedChatArtifactSummary {
  html: string;
  card?: InteractiveVisualCard;
}

export interface CopilotArtifactsListParams {
  limit?: number;
  kind?: ChatArtifactKind;
}

export interface CopilotArtifactsListResult {
  artifacts: PersistedChatArtifactSummary[];
  maxItems: number;
}

export interface CopilotArtifactsGetParams {
  id: string;
}

export interface CopilotArtifactsGetResult {
  artifact: PersistedChatArtifactRecord;
}

export interface CopilotArtifactsRegisterParams {
  title?: string;
  summary?: string;
  /** Allowlisted local `.html` file path (validated server-side with lstat/realpath; never echoed back). */
  filePath?: string;
  /** Retained run ID owning `artifactPath`. */
  runId?: string;
  /** Safe relative `.html` path within the retained run bundle (e.g. `artifacts/report.html`). */
  artifactPath?: string;
  bundleDigest?: string;
}

export interface CopilotArtifactsRegisterResult {
  artifact: PersistedChatArtifactSummary;
  created: boolean;
}

export type NativeInteractiveCard =
  | InteractiveChoiceCard
  | InteractiveDispatchCard
  | InteractiveNavigateCard
  | InteractiveMediaCard
  | InteractiveDiffCard
  | InteractiveReviewGateCard
  | InteractiveConfirmCard
  | InteractiveVisualCard;

/** Lifecycle phase for a rendered interactive card proposal. */
export type InteractiveCardPhase =
  | 'open'
  | 'queued'
  | 'submitted'
  | 'dispatching'
  | 'dispatched'
  | 'dispatch-uncertain'
  | 'dismissed'
  | 'replaced';

/** Explicit operator decision receipt (cards propose; only user actions produce receipts). */
export type InteractiveCardReceipt =
  | { phase: 'queued'; commandId: string; summary: string }
  | { phase: 'submitted'; summary: string }
  | { phase: 'dispatching'; summary: string }
  | { phase: 'dispatched'; runId: string; summary: string }
  | { phase: 'dispatch-uncertain'; summary: string; message?: string }
  | { phase: 'dismissed' };

/** Pluggable parser/validator spec so future card kinds extend the same envelope cleanly. */
export interface InteractiveCardKindSpec<
  TCard extends InteractiveCardEnvelope = InteractiveCardEnvelope,
> {
  readonly kind: TCard['kind'];
  parse(raw: Readonly<Record<string, unknown>>, envelope: InteractiveCardEnvelope): TCard | null;
}

export type InteractiveCardSegment<TCard extends InteractiveCardEnvelope = NativeInteractiveCard> =
  | { type: 'markdown'; text: string }
  | { type: 'card'; card: TCard; index: number };

export interface InteractiveDispatchSelection {
  project?: string;
  task?: string;
  flow?: string;
  machine?: string;
  slot?: string;
  runner?: string;
  model?: string;
  effort?: string;
  note?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/** True when `key` is safe to store in a plain record without colliding with Object.prototype. */
export function isSafeInteractiveCardKey(key: string): boolean {
  return !RESERVED_RECORD_KEYS.has(key) && !(key in Object.prototype);
}

function readRequiredString(
  record: Readonly<Record<string, unknown>>,
  key: string,
  maxLength: number,
): string | null {
  if (!Object.hasOwn(record, key)) return null;
  const raw = record[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

function readOptionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
  maxLength: number,
): { ok: true; value: string | undefined } | { ok: false } {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = record[key];
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length > maxLength) return { ok: false };
  return { ok: true, value: trimmed || undefined };
}

function readOptionalBoolean(
  record: Readonly<Record<string, unknown>>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false } {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = record[key];
  if (typeof raw !== 'boolean') return { ok: false };
  return { ok: true, value: raw };
}

function validateChoiceOption(raw: unknown): InteractiveChoiceOption | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, CHOICE_OPTION_KEYS)) return null;
  const id = readOptionalString(raw, 'id', MAX_ID_CHARS);
  if (!id.ok) return null;
  const label = readRequiredString(raw, 'label', MAX_OPTION_LABEL_CHARS);
  if (!label) return null;
  const description = readOptionalString(raw, 'description', MAX_OPTION_DESCRIPTION_CHARS);
  if (!description.ok) return null;
  const badge = readOptionalString(raw, 'badge', MAX_BADGE_CHARS);
  if (!badge.ok) return null;
  const recommended = readOptionalBoolean(raw, 'recommended');
  if (!recommended.ok) return null;

  return {
    ...(id.value !== undefined ? { id: id.value } : {}),
    label,
    ...(description.value !== undefined ? { description: description.value } : {}),
    ...(badge.value !== undefined ? { badge: badge.value } : {}),
    ...(recommended.value !== undefined ? { recommended: recommended.value } : {}),
  };
}

function validateChoiceQuestion(raw: unknown): InteractiveChoiceQuestion | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, CHOICE_QUESTION_KEYS)) return null;
  const id = readRequiredString(raw, 'id', MAX_ID_CHARS);
  if (!id || !isSafeInteractiveCardKey(id)) return null;
  const prompt = readRequiredString(raw, 'prompt', MAX_PROMPT_CHARS);
  if (!prompt) return null;
  const multiSelect = readOptionalBoolean(raw, 'multiSelect');
  if (!multiSelect.ok) return null;
  const allowCustom = readOptionalBoolean(raw, 'allowCustom');
  if (!allowCustom.ok) return null;

  if (
    !Array.isArray(raw.options) ||
    raw.options.length < 1 ||
    raw.options.length > MAX_OPTIONS_PER_QUESTION
  ) {
    return null;
  }

  const options: InteractiveChoiceOption[] = [];
  const seenLabels = new Set<string>();
  for (const item of raw.options) {
    const option = validateChoiceOption(item);
    if (!option) return null;
    if (seenLabels.has(option.label)) return null;
    seenLabels.add(option.label);
    options.push(option);
  }

  return {
    id,
    prompt,
    ...(multiSelect.value !== undefined ? { multiSelect: multiSelect.value } : {}),
    ...(allowCustom.value !== undefined ? { allowCustom: allowCustom.value } : {}),
    options,
  };
}

const CHOICE_CARD_KIND: InteractiveCardKindSpec<InteractiveChoiceCard> = {
  kind: 'choice',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, CHOICE_CARD_KEYS)) return null;
    if (
      !Array.isArray(raw.questions) ||
      raw.questions.length < 1 ||
      raw.questions.length > MAX_QUESTIONS
    ) {
      return null;
    }
    const questions: InteractiveChoiceQuestion[] = [];
    const seenIds = new Set<string>();
    for (const item of raw.questions) {
      const question = validateChoiceQuestion(item);
      if (!question) return null;
      if (seenIds.has(question.id)) return null;
      seenIds.add(question.id);
      questions.push(question);
    }
    return {
      ...envelope,
      kind: 'choice',
      questions,
    };
  },
};

const DISPATCH_CARD_KIND: InteractiveCardKindSpec<InteractiveDispatchCard> = {
  kind: 'dispatch',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, DISPATCH_CARD_KEYS)) return null;
    const project = readOptionalString(raw, 'project', MAX_FIELD_CHARS);
    const task = readOptionalString(raw, 'task', MAX_TASK_CHARS);
    const flow = readOptionalString(raw, 'flow', MAX_FIELD_CHARS);
    const machine = readOptionalString(raw, 'machine', MAX_FIELD_CHARS);
    const slot = readOptionalString(raw, 'slot', MAX_FIELD_CHARS);
    const runner = readOptionalString(raw, 'runner', MAX_FIELD_CHARS);
    const model = readOptionalString(raw, 'model', MAX_FIELD_CHARS);
    const effort = readOptionalString(raw, 'effort', MAX_FIELD_CHARS);
    const allowDirectDispatch = readOptionalBoolean(raw, 'allowDirectDispatch');

    if (
      !project.ok ||
      !task.ok ||
      !flow.ok ||
      !machine.ok ||
      !slot.ok ||
      !runner.ok ||
      !model.ok ||
      !effort.ok ||
      !allowDirectDispatch.ok
    ) {
      return null;
    }

    return {
      ...envelope,
      kind: 'dispatch',
      ...(project.value !== undefined ? { project: project.value } : {}),
      ...(task.value !== undefined ? { task: task.value } : {}),
      ...(flow.value !== undefined ? { flow: flow.value } : {}),
      ...(machine.value !== undefined ? { machine: machine.value } : {}),
      ...(slot.value !== undefined ? { slot: slot.value } : {}),
      ...(runner.value !== undefined ? { runner: runner.value } : {}),
      ...(model.value !== undefined ? { model: model.value } : {}),
      ...(effort.value !== undefined ? { effort: effort.value } : {}),
      ...(allowDirectDispatch.value !== undefined
        ? { allowDirectDispatch: allowDirectDispatch.value }
        : {}),
    };
  },
};

const VALID_RUN_TABS = new Set<InteractiveCardRunTab>(['overview', 'evidence', 'timeline', 'diff']);
const VALID_SLOT_TABS = new Set<InteractiveCardSlotTab>(['overview', 'terminal', 'diff']);
const VALID_MEDIA_KINDS = new Set<InteractiveMediaKind>(['image', 'video']);
const VALID_DIFF_STATUSES = new Set<InteractiveDiffFileStatus>([
  'added',
  'modified',
  'deleted',
  'renamed',
]);
const VALID_REVIEW_VERDICTS = new Set<InteractiveReviewClaimVerdict>([
  'proven',
  'awaiting-review',
  'failed',
  'unverified',
]);
const VALID_ACTION_TONES = new Set<InteractiveReviewGateActionTone>([
  'primary',
  'danger',
  'neutral',
]);
const VALID_CONFIRM_SEVERITIES = new Set<InteractiveConfirmSeverity>([
  'info',
  'warning',
  'destructive',
]);

/** True when `value` is a safe relative artifact or repository file path (no traversal, root, backslash, or URL scheme). */
export function isSafeInteractiveArtifactPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ARTIFACT_PATH_CHARS) return false;
  if (trimmed.startsWith('/') || trimmed.endsWith('/')) return false;
  if (/[\\\u0000-\u001f\u007f?#]/.test(trimmed)) return false;
  if (URL_SCHEME_RE.test(trimmed)) return false;
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
  }
  return true;
}

function readSafeArtifactPath(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  if (!Object.hasOwn(record, key)) return null;
  const raw = record[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!isSafeInteractiveArtifactPath(trimmed)) return null;
  return trimmed;
}

function readNonNegativeInt(
  record: Readonly<Record<string, unknown>>,
  key: string,
  max: number,
): number | null {
  if (!Object.hasOwn(record, key)) return null;
  const raw = record[key];
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > max) return null;
  return raw;
}

function readOptionalBundleDigest(
  record: Readonly<Record<string, unknown>>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false } {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = record[key];
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim().toLowerCase();
  if (!SAFE_BUNDLE_DIGEST_RE.test(trimmed)) return { ok: false };
  // Normalize optional `sha256:` prefix to bare 64-char lowercase hex matching retainedRunBundleRef.
  const normalized = trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
  return { ok: true, value: normalized };
}

function readOptionalSha256(
  record: Readonly<Record<string, unknown>>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false } {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = record[key];
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim().toLowerCase();
  if (!SAFE_SHA256_RE.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

function readOptionalSafeViewId(
  record: Readonly<Record<string, unknown>>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false } {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const value = readSafeViewId(record, key);
  if (!value) return { ok: false };
  return { ok: true, value };
}

function clampDiffSnippet(raw: string): string | undefined {
  const normalized = raw.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  if (!normalized.trim()) return undefined;
  const lines = normalized.split('\n');
  let truncated = false;
  let joined = normalized;
  if (lines.length > MAX_DIFF_SNIPPET_LINES) {
    // Reserve the final line for the truncation marker so total lines never exceed MAX_DIFF_SNIPPET_LINES.
    joined = lines.slice(0, MAX_DIFF_SNIPPET_LINES - 1).join('\n');
    truncated = true;
  }
  if (joined.length > MAX_DIFF_SNIPPET_CHARS) {
    return `${joined.slice(0, MAX_DIFF_SNIPPET_CHARS - 1)}…`;
  }
  if (truncated) {
    return joined.length + 2 <= MAX_DIFF_SNIPPET_CHARS
      ? `${joined}\n…`
      : `${joined.slice(0, MAX_DIFF_SNIPPET_CHARS - 2)}\n…`;
  }
  return joined;
}

function readSafeViewId(record: Readonly<Record<string, unknown>>, key: string): string | null {
  if (!Object.hasOwn(record, key)) return null;
  const raw = record[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!SAFE_VIEW_ID_RE.test(trimmed)) return null;
  return trimmed;
}

/** Validate a typed semantic navigation target (strictly Farmslot-native views; never raw URLs). */
export function validateInteractiveCardTarget(raw: unknown): InteractiveCardTarget | null {
  if (!isPlainRecord(raw)) return null;
  const view = raw.view;
  if (typeof view !== 'string' || !Object.hasOwn(TARGET_KEYS_BY_VIEW, view)) return null;
  const allowedKeys = TARGET_KEYS_BY_VIEW[view];
  if (!allowedKeys || !hasOnlyKeys(raw, allowedKeys)) return null;

  switch (view) {
    case 'run': {
      const runId = readSafeViewId(raw, 'runId');
      if (!runId) return null;
      const decisionId = readOptionalSafeViewId(raw, 'decisionId');
      const bundleDigest = readOptionalBundleDigest(raw, 'bundleDigest');
      if (!decisionId.ok || !bundleDigest.ok) return null;
      const tab = raw.tab;
      if (tab !== undefined) {
        if (typeof tab !== 'string' || !VALID_RUN_TABS.has(tab as InteractiveCardRunTab)) {
          return null;
        }
        return {
          view: 'run',
          runId,
          tab: tab as InteractiveCardRunTab,
          ...(decisionId.value !== undefined ? { decisionId: decisionId.value } : {}),
          ...(bundleDigest.value !== undefined ? { bundleDigest: bundleDigest.value } : {}),
        };
      }
      return {
        view: 'run',
        runId,
        ...(decisionId.value !== undefined ? { decisionId: decisionId.value } : {}),
        ...(bundleDigest.value !== undefined ? { bundleDigest: bundleDigest.value } : {}),
      };
    }
    case 'slot': {
      const slotId = readSafeViewId(raw, 'slotId');
      if (!slotId) return null;
      const tab = raw.tab;
      if (tab !== undefined) {
        if (typeof tab !== 'string' || !VALID_SLOT_TABS.has(tab as InteractiveCardSlotTab)) {
          return null;
        }
        return { view: 'slot', slotId, tab: tab as InteractiveCardSlotTab };
      }
      return { view: 'slot', slotId };
    }
    case 'devices': {
      if (raw.panes === undefined) return { view: 'devices' };
      if (
        !Array.isArray(raw.panes) ||
        raw.panes.length === 0 ||
        raw.panes.length > MAX_DEVICE_PANES
      ) {
        return null;
      }
      const panes: string[] = [];
      for (const pane of raw.panes) {
        if (typeof pane !== 'string') return null;
        const trimmed = pane.trim();
        if (!SAFE_DEVICE_PANE_RE.test(trimmed)) return null;
        panes.push(trimmed);
      }
      return { view: 'devices', panes };
    }
    case 'pr': {
      let repo: string | undefined;
      if (raw.repo !== undefined) {
        if (typeof raw.repo !== 'string') return null;
        const trimmed = raw.repo.trim();
        if (!SAFE_REPO_RE.test(trimmed)) return null;
        repo = trimmed;
      }
      let number: number | undefined;
      if (raw.number !== undefined) {
        if (
          typeof raw.number !== 'number' ||
          !Number.isSafeInteger(raw.number) ||
          raw.number < 1 ||
          raw.number > 1_000_000
        ) {
          return null;
        }
        number = raw.number;
      }
      if (number !== undefined && repo === undefined) return null;
      return {
        view: 'pr',
        ...(repo !== undefined ? { repo } : {}),
        ...(number !== undefined ? { number } : {}),
      };
    }
    case 'backlog': {
      if (raw.itemId === undefined) return { view: 'backlog' };
      const itemId = readSafeViewId(raw, 'itemId');
      if (!itemId) return null;
      return { view: 'backlog', itemId };
    }
    case 'settings':
      return { view: 'settings' };
    default:
      return null;
  }
}

function validateInteractiveCardLink(raw: unknown): InteractiveCardLink | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, LINK_KEYS)) return null;
  const label = readRequiredString(raw, 'label', MAX_OPTION_LABEL_CHARS);
  if (!label) return null;
  const description = readOptionalString(raw, 'description', MAX_OPTION_DESCRIPTION_CHARS);
  if (!description.ok) return null;
  const target = validateInteractiveCardTarget(raw.target);
  if (!target) return null;
  return {
    label,
    ...(description.value !== undefined ? { description: description.value } : {}),
    target,
  };
}

function validateOptionalLinks(
  raw: Readonly<Record<string, unknown>>,
): { ok: true; value: InteractiveCardLink[] | undefined } | { ok: false } {
  if (!Object.hasOwn(raw, 'links') || raw.links === undefined) {
    return { ok: true, value: undefined };
  }
  if (!Array.isArray(raw.links) || raw.links.length > MAX_LINKS) return { ok: false };
  const links: InteractiveCardLink[] = [];
  for (const item of raw.links) {
    const parsed = validateInteractiveCardLink(item);
    if (!parsed) return { ok: false };
    links.push(parsed);
  }
  return { ok: true, value: links.length > 0 ? links : undefined };
}

function validateOptionalTarget(
  raw: Readonly<Record<string, unknown>>,
  key: string,
): { ok: true; value: InteractiveCardTarget | undefined } | { ok: false } {
  if (!Object.hasOwn(raw, key) || raw[key] === undefined) {
    return { ok: true, value: undefined };
  }
  const parsed = validateInteractiveCardTarget(raw[key]);
  if (!parsed) return { ok: false };
  return { ok: true, value: parsed };
}

function validateMediaItem(raw: unknown): InteractiveMediaItem | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, MEDIA_ITEM_KEYS)) return null;
  const kind = raw.kind;
  if (typeof kind !== 'string' || !VALID_MEDIA_KINDS.has(kind as InteractiveMediaKind)) return null;
  const label = readRequiredString(raw, 'label', MAX_OPTION_LABEL_CHARS);
  if (!label) return null;
  const caption = readOptionalString(raw, 'caption', MAX_OPTION_DESCRIPTION_CHARS);
  if (!caption.ok) return null;
  const runId = readSafeViewId(raw, 'runId');
  if (!runId) return null;
  const artifactPath = readSafeArtifactPath(raw, 'artifactPath');
  if (!artifactPath) return null;
  if (kind === 'image' && !SAFE_IMAGE_EXT_RE.test(artifactPath)) return null;
  if (kind === 'video' && !isRunEvidenceVideoArtifact({ path: artifactPath })) return null;
  const bundleDigest = readOptionalBundleDigest(raw, 'bundleDigest');
  const decisionId = readOptionalSafeViewId(raw, 'decisionId');
  const sha256 = readOptionalSha256(raw, 'sha256');
  if (!bundleDigest.ok || !decisionId.ok || !sha256.ok) return null;
  return {
    kind: kind as InteractiveMediaKind,
    label,
    ...(caption.value !== undefined ? { caption: caption.value } : {}),
    runId,
    artifactPath,
    ...(bundleDigest.value !== undefined ? { bundleDigest: bundleDigest.value } : {}),
    ...(decisionId.value !== undefined ? { decisionId: decisionId.value } : {}),
    ...(sha256.value !== undefined ? { sha256: sha256.value } : {}),
  };
}

const MEDIA_CARD_KIND: InteractiveCardKindSpec<InteractiveMediaCard> = {
  kind: 'media',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, MEDIA_CARD_KEYS)) return null;
    if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > MAX_MEDIA_ITEMS) {
      return null;
    }
    const items: InteractiveMediaItem[] = [];
    for (const entry of raw.items) {
      const item = validateMediaItem(entry);
      if (!item) return null;
      items.push(item);
    }
    const openTarget = validateOptionalTarget(raw, 'openTarget');
    if (!openTarget.ok) return null;
    return {
      ...envelope,
      kind: 'media',
      items,
      ...(openTarget.value !== undefined ? { openTarget: openTarget.value } : {}),
    };
  },
};

function validateDiffSummary(raw: unknown): InteractiveDiffSummary | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, DIFF_SUMMARY_KEYS)) return null;
  const filesChanged = readNonNegativeInt(raw, 'filesChanged', MAX_DIFF_STAT);
  const additions = readNonNegativeInt(raw, 'additions', MAX_DIFF_STAT);
  const deletions = readNonNegativeInt(raw, 'deletions', MAX_DIFF_STAT);
  if (filesChanged === null || additions === null || deletions === null) return null;
  return { filesChanged, additions, deletions };
}

function validateDiffFile(raw: unknown): InteractiveDiffFile | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, DIFF_FILE_KEYS)) return null;
  const path = readSafeArtifactPath(raw, 'path');
  if (!path) return null;
  const additions = readNonNegativeInt(raw, 'additions', MAX_DIFF_STAT);
  const deletions = readNonNegativeInt(raw, 'deletions', MAX_DIFF_STAT);
  if (additions === null || deletions === null) return null;
  let status: InteractiveDiffFileStatus | undefined;
  if (Object.hasOwn(raw, 'status') && raw.status !== undefined) {
    if (
      typeof raw.status !== 'string' ||
      !VALID_DIFF_STATUSES.has(raw.status as InteractiveDiffFileStatus)
    ) {
      return null;
    }
    status = raw.status as InteractiveDiffFileStatus;
  }
  let snippet: string | undefined;
  if (Object.hasOwn(raw, 'snippet') && raw.snippet !== undefined) {
    if (typeof raw.snippet !== 'string') return null;
    snippet = clampDiffSnippet(raw.snippet);
  }
  return {
    path,
    additions,
    deletions,
    ...(status !== undefined ? { status } : {}),
    ...(snippet !== undefined ? { snippet } : {}),
  };
}

const DIFF_CARD_KIND: InteractiveCardKindSpec<InteractiveDiffCard> = {
  kind: 'diff',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, DIFF_CARD_KEYS)) return null;
    const summary = validateDiffSummary(raw.summary);
    if (!summary) return null;
    if (!Array.isArray(raw.files) || raw.files.length < 1 || raw.files.length > MAX_DIFF_FILES) {
      return null;
    }
    const files: InteractiveDiffFile[] = [];
    for (const entry of raw.files) {
      const file = validateDiffFile(entry);
      if (!file) return null;
      files.push(file);
    }
    const openTarget = validateOptionalTarget(raw, 'openTarget');
    if (!openTarget.ok) return null;
    return {
      ...envelope,
      kind: 'diff',
      summary,
      files,
      ...(openTarget.value !== undefined ? { openTarget: openTarget.value } : {}),
    };
  },
};

function validateReviewClaim(raw: unknown): InteractiveReviewClaim | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, REVIEW_CLAIM_KEYS)) return null;
  const id = readRequiredString(raw, 'id', MAX_ID_CHARS);
  if (!id || !isSafeInteractiveCardKey(id)) return null;
  const label = readRequiredString(raw, 'label', MAX_OPTION_LABEL_CHARS);
  if (!label) return null;
  const verdict = raw.verdict;
  if (
    typeof verdict !== 'string' ||
    !VALID_REVIEW_VERDICTS.has(verdict as InteractiveReviewClaimVerdict)
  ) {
    return null;
  }
  return {
    id,
    label,
    verdict: verdict as InteractiveReviewClaimVerdict,
  };
}

function validateReviewGateAction(raw: unknown): InteractiveReviewGateAction | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, REVIEW_GATE_ACTION_KEYS)) return null;
  const id = readRequiredString(raw, 'id', MAX_ID_CHARS);
  if (!id || !isSafeInteractiveCardKey(id)) return null;
  const label = readRequiredString(raw, 'label', MAX_SUBMIT_LABEL_CHARS);
  if (!label) return null;
  const description = readOptionalString(raw, 'description', MAX_OPTION_DESCRIPTION_CHARS);
  if (!description.ok) return null;
  let tone: InteractiveReviewGateActionTone | undefined;
  if (Object.hasOwn(raw, 'tone') && raw.tone !== undefined) {
    if (
      typeof raw.tone !== 'string' ||
      !VALID_ACTION_TONES.has(raw.tone as InteractiveReviewGateActionTone)
    ) {
      return null;
    }
    tone = raw.tone as InteractiveReviewGateActionTone;
  }
  return {
    id,
    label,
    ...(description.value !== undefined ? { description: description.value } : {}),
    ...(tone !== undefined ? { tone } : {}),
  };
}

const REVIEW_GATE_CARD_KIND: InteractiveCardKindSpec<InteractiveReviewGateCard> = {
  kind: 'review-gate',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, REVIEW_GATE_CARD_KEYS)) return null;
    const runId = readSafeViewId(raw, 'runId');
    if (!runId) return null;
    const decisionId = readOptionalSafeViewId(raw, 'decisionId');
    const bundleDigest = readOptionalBundleDigest(raw, 'bundleDigest');
    const ticket = readOptionalString(raw, 'ticket', MAX_FIELD_CHARS);
    const costLabel = readOptionalString(raw, 'costLabel', MAX_BADGE_CHARS);
    const statusBadge = readOptionalString(raw, 'statusBadge', MAX_BADGE_CHARS);
    if (!decisionId.ok || !bundleDigest.ok || !ticket.ok || !costLabel.ok || !statusBadge.ok) {
      return null;
    }

    let claims: InteractiveReviewClaim[] | undefined;
    if (Object.hasOwn(raw, 'claims') && raw.claims !== undefined) {
      if (!Array.isArray(raw.claims) || raw.claims.length > MAX_REVIEW_CLAIMS) return null;
      const seenClaimIds = new Set<string>();
      const parsedClaims: InteractiveReviewClaim[] = [];
      for (const entry of raw.claims) {
        const claim = validateReviewClaim(entry);
        if (!claim || seenClaimIds.has(claim.id)) return null;
        seenClaimIds.add(claim.id);
        parsedClaims.push(claim);
      }
      if (parsedClaims.length > 0) claims = parsedClaims;
    }

    let derivedDecisionId = decisionId.value;
    let derivedBundleDigest = bundleDigest.value;

    let rawMedia: InteractiveMediaItem[] | undefined;
    if (Object.hasOwn(raw, 'media') && raw.media !== undefined) {
      if (!Array.isArray(raw.media) || raw.media.length > MAX_REVIEW_GATE_MEDIA) return null;
      const parsedMedia: InteractiveMediaItem[] = [];
      for (const entry of raw.media) {
        const item = validateMediaItem(entry);
        if (!item) return null;
        // Bind every review-gate thumbnail strictly to the gate's own run and one consistent snapshot scope.
        if (item.runId !== runId) return null;
        if (item.decisionId) {
          if (derivedDecisionId && item.decisionId !== derivedDecisionId) return null;
          derivedDecisionId = item.decisionId;
        }
        if (item.bundleDigest) {
          if (derivedBundleDigest && item.bundleDigest !== derivedBundleDigest) return null;
          derivedBundleDigest = item.bundleDigest;
        }
        parsedMedia.push(item);
      }
      if (parsedMedia.length > 0) rawMedia = parsedMedia;
    }

    const openTarget = validateOptionalTarget(raw, 'openTarget');
    if (!openTarget.ok) return null;
    let resolvedOpenTarget = openTarget.value;
    if (resolvedOpenTarget?.view === 'run' && resolvedOpenTarget.runId === runId) {
      if (resolvedOpenTarget.decisionId) {
        if (derivedDecisionId && resolvedOpenTarget.decisionId !== derivedDecisionId) return null;
        derivedDecisionId = resolvedOpenTarget.decisionId;
      }
      if (resolvedOpenTarget.bundleDigest) {
        if (derivedBundleDigest && resolvedOpenTarget.bundleDigest !== derivedBundleDigest) {
          return null;
        }
        derivedBundleDigest = resolvedOpenTarget.bundleDigest;
      }
      resolvedOpenTarget = {
        ...resolvedOpenTarget,
        ...(derivedDecisionId ? { decisionId: derivedDecisionId } : {}),
        ...(derivedBundleDigest ? { bundleDigest: derivedBundleDigest } : {}),
      };
    }

    let media: InteractiveMediaItem[] | undefined;
    if (rawMedia) {
      // Retained-run-artifacts contract: review-gate thumbnails must pin to an immutable bundle
      // digest so refreshing a gate decision cannot swap bytes beneath an earlier card's claims.
      if (!derivedBundleDigest) return null;
      media = rawMedia.map((item) => ({
        ...item,
        bundleDigest: derivedBundleDigest,
        ...(derivedDecisionId ? { decisionId: derivedDecisionId } : {}),
      }));
    }

    if (
      !Array.isArray(raw.actions) ||
      raw.actions.length < 1 ||
      raw.actions.length > MAX_REVIEW_GATE_ACTIONS
    ) {
      return null;
    }
    const actions: InteractiveReviewGateAction[] = [];
    const seenActionIds = new Set<string>();
    for (const entry of raw.actions) {
      const action = validateReviewGateAction(entry);
      if (!action || seenActionIds.has(action.id)) return null;
      seenActionIds.add(action.id);
      actions.push(action);
    }

    return {
      ...envelope,
      kind: 'review-gate',
      runId,
      ...(derivedDecisionId !== undefined ? { decisionId: derivedDecisionId } : {}),
      ...(derivedBundleDigest !== undefined ? { bundleDigest: derivedBundleDigest } : {}),
      ...(ticket.value !== undefined ? { ticket: ticket.value } : {}),
      ...(costLabel.value !== undefined ? { costLabel: costLabel.value } : {}),
      ...(statusBadge.value !== undefined ? { statusBadge: statusBadge.value } : {}),
      ...(claims !== undefined ? { claims } : {}),
      ...(media !== undefined ? { media } : {}),
      ...(resolvedOpenTarget !== undefined ? { openTarget: resolvedOpenTarget } : {}),
      actions,
    };
  },
};

function sanitizeSingleLineReplyField(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasConflictingConfirmLabels(
  confirmLabel: string | undefined,
  cancelLabel: string | undefined,
): boolean {
  const cleanConfirm = confirmLabel ? sanitizeSingleLineReplyField(confirmLabel) : undefined;
  const cleanCancel = cancelLabel ? sanitizeSingleLineReplyField(cancelLabel) : undefined;
  if (cleanConfirm && CONFIRM_CANCEL_CONFLICT_RE.test(cleanConfirm)) return true;
  if (cleanCancel && CANCEL_CONFIRM_CONFLICT_RE.test(cleanCancel)) return true;
  const normalizedConfirm = (cleanConfirm ?? 'Confirm').toLowerCase();
  const normalizedCancel = (cleanCancel ?? 'Cancel').toLowerCase();
  return normalizedConfirm === normalizedCancel;
}

/**
 * Resolve visibly distinct, client-owned Confirm / Cancel labels so untrusted prompt text
 * cannot disguise a Confirm button as Cancel or vice versa.
 */
export function resolveConfirmCardLabels(
  card: Pick<InteractiveConfirmCard, 'confirmLabel' | 'cancelLabel'>,
): { confirmText: string; cancelText: string } {
  const rawConfirm = card.confirmLabel
    ? sanitizeSingleLineReplyField(card.confirmLabel) || undefined
    : undefined;
  const rawCancel = card.cancelLabel
    ? sanitizeSingleLineReplyField(card.cancelLabel) || undefined
    : undefined;
  const conflict = hasConflictingConfirmLabels(rawConfirm, rawCancel);
  const safeConfirm = conflict || !rawConfirm ? undefined : rawConfirm;
  const safeCancel = conflict || !rawCancel ? undefined : rawCancel;

  const confirmText = !safeConfirm
    ? 'Confirm'
    : /^confirm(?:\s|·|$)/i.test(safeConfirm)
      ? safeConfirm
      : `Confirm · ${safeConfirm}`;
  const cancelText = !safeCancel
    ? 'Cancel'
    : /^cancel(?:\s|·|$)/i.test(safeCancel)
      ? safeCancel
      : `Cancel · ${safeCancel}`;
  return { confirmText, cancelText };
}

const CONFIRM_CARD_KIND: InteractiveCardKindSpec<InteractiveConfirmCard> = {
  kind: 'confirm',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, CONFIRM_CARD_KEYS)) return null;
    let severity: InteractiveConfirmSeverity | undefined;
    if (Object.hasOwn(raw, 'severity') && raw.severity !== undefined) {
      if (
        typeof raw.severity !== 'string' ||
        !VALID_CONFIRM_SEVERITIES.has(raw.severity as InteractiveConfirmSeverity)
      ) {
        return null;
      }
      severity = raw.severity as InteractiveConfirmSeverity;
    }

    let steps: string[] | undefined;
    if (Object.hasOwn(raw, 'steps') && raw.steps !== undefined) {
      if (!Array.isArray(raw.steps) || raw.steps.length > MAX_CONFIRM_STEPS) return null;
      const parsedSteps: string[] = [];
      for (const entry of raw.steps) {
        if (typeof entry !== 'string') return null;
        const trimmed = entry.trim();
        if (!trimmed || trimmed.length > MAX_PROMPT_CHARS) return null;
        parsedSteps.push(trimmed);
      }
      if (parsedSteps.length > 0) steps = parsedSteps;
    }

    const confirmLabel = readOptionalString(raw, 'confirmLabel', MAX_SUBMIT_LABEL_CHARS);
    const cancelLabel = readOptionalString(raw, 'cancelLabel', MAX_SUBMIT_LABEL_CHARS);
    const allowEdit = readOptionalBoolean(raw, 'allowEdit');
    if (!confirmLabel.ok || !cancelLabel.ok || !allowEdit.ok) return null;
    if (hasConflictingConfirmLabels(confirmLabel.value, cancelLabel.value)) return null;

    return {
      ...envelope,
      kind: 'confirm',
      ...(severity !== undefined ? { severity } : {}),
      ...(steps !== undefined ? { steps } : {}),
      ...(confirmLabel.value !== undefined ? { confirmLabel: confirmLabel.value } : {}),
      ...(cancelLabel.value !== undefined ? { cancelLabel: cancelLabel.value } : {}),
      ...(allowEdit.value !== undefined ? { allowEdit: allowEdit.value } : {}),
    };
  },
};

const TEXT_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength;
}

const VISUAL_CARD_KIND: InteractiveCardKindSpec<InteractiveVisualCard> = {
  kind: 'visual',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, VISUAL_CARD_KEYS)) return null;
    if (envelope.title.length > MAX_VISUAL_TITLE_CHARS) return null;

    if (!Object.hasOwn(raw, 'html') || typeof raw.html !== 'string') return null;
    const rawHtml = raw.html;
    const trimmedHtml = rawHtml.trim();
    if (!trimmedHtml) return null;
    if (utf8ByteLength(rawHtml) > MAX_VISUAL_HTML_BYTES) return null;

    const summary = readOptionalString(raw, 'summary', MAX_VISUAL_SUMMARY_CHARS);
    if (!summary.ok) return null;

    let height: number | undefined;
    if (Object.hasOwn(raw, 'height') && raw.height !== undefined) {
      if (typeof raw.height !== 'number' || !Number.isFinite(raw.height)) return null;
      height = Math.round(Math.min(MAX_VISUAL_HEIGHT, Math.max(MIN_VISUAL_HEIGHT, raw.height)));
    }

    const annotatable = readOptionalBoolean(raw, 'annotatable');
    if (!annotatable.ok) return null;

    return {
      ...envelope,
      kind: 'visual',
      ...(summary.value !== undefined ? { summary: summary.value } : {}),
      html: trimmedHtml,
      ...(height !== undefined ? { height } : {}),
      annotatable: annotatable.value ?? true,
    };
  },
};

const NAVIGATE_CARD_KIND: InteractiveCardKindSpec<InteractiveNavigateCard> = {
  kind: 'navigate',
  parse(raw, envelope) {
    if (!hasOnlyKeys(raw, NAVIGATE_CARD_KEYS)) return null;
    if (!envelope.links || envelope.links.length < 1) return null;
    return {
      ...envelope,
      kind: 'navigate',
      links: envelope.links,
    };
  },
};

/** Built-in v1 card kinds registered in the default parser. */
export const BUILTIN_INTERACTIVE_CARD_KINDS: readonly InteractiveCardKindSpec<NativeInteractiveCard>[] =
  [
    CHOICE_CARD_KIND,
    DISPATCH_CARD_KIND,
    NAVIGATE_CARD_KIND,
    MEDIA_CARD_KIND,
    DIFF_CARD_KIND,
    REVIEW_GATE_CARD_KIND,
    CONFIRM_CARD_KIND,
    VISUAL_CARD_KIND,
  ];

function parseEnvelope(raw: Readonly<Record<string, unknown>>): InteractiveCardEnvelope | null {
  if (
    Object.hasOwn(raw, 'version') &&
    raw.version !== undefined &&
    raw.version !== INTERACTIVE_CARD_VERSION
  ) {
    return null;
  }
  const kind = readRequiredString(raw, 'kind', MAX_ID_CHARS);
  if (!kind) return null;
  const id = readOptionalString(raw, 'id', MAX_ID_CHARS);
  if (!id.ok) return null;
  const title = readRequiredString(raw, 'title', MAX_TITLE_CHARS);
  if (!title) return null;
  const detail = readOptionalString(raw, 'detail', MAX_DETAIL_CHARS);
  if (!detail.ok) return null;
  const submitLabel = readOptionalString(raw, 'submitLabel', MAX_SUBMIT_LABEL_CHARS);
  if (!submitLabel.ok) return null;
  const links = validateOptionalLinks(raw);
  if (!links.ok) return null;

  return {
    ...(raw.version === INTERACTIVE_CARD_VERSION ? { version: INTERACTIVE_CARD_VERSION } : {}),
    kind,
    ...(id.value !== undefined ? { id: id.value } : {}),
    title,
    ...(detail.value !== undefined ? { detail: detail.value } : {}),
    ...(submitLabel.value !== undefined ? { submitLabel: submitLabel.value } : {}),
    ...(links.value !== undefined ? { links: links.value } : {}),
  };
}

/** Validate a parsed JSON value against the built-in and optional extra card kind specs. */
export function validateInteractiveCard(raw: unknown): NativeInteractiveCard | null;
export function validateInteractiveCard<TExtra extends InteractiveCardEnvelope>(
  raw: unknown,
  extraKinds: readonly InteractiveCardKindSpec<TExtra>[],
): NativeInteractiveCard | TExtra | null;
export function validateInteractiveCard<TExtra extends InteractiveCardEnvelope = never>(
  raw: unknown,
  extraKinds?: readonly InteractiveCardKindSpec<TExtra>[],
): NativeInteractiveCard | TExtra | null {
  if (!isPlainRecord(raw)) return null;
  const envelope = parseEnvelope(raw);
  if (!envelope) return null;

  for (const spec of BUILTIN_INTERACTIVE_CARD_KINDS) {
    if (spec.kind === envelope.kind) {
      return spec.parse(raw, envelope);
    }
  }
  if (extraKinds) {
    for (const spec of extraKinds) {
      if (spec.kind === envelope.kind) {
        return spec.parse(raw, envelope);
      }
    }
  }
  return null;
}

/** Parse and validate a single raw JSON block body from a `farmslot-card` fence. */
export function parseInteractiveCardBlock(jsonBody: string): NativeInteractiveCard | null;
export function parseInteractiveCardBlock<TExtra extends InteractiveCardEnvelope>(
  jsonBody: string,
  extraKinds: readonly InteractiveCardKindSpec<TExtra>[],
): NativeInteractiveCard | TExtra | null;
export function parseInteractiveCardBlock<TExtra extends InteractiveCardEnvelope = never>(
  jsonBody: string,
  extraKinds?: readonly InteractiveCardKindSpec<TExtra>[],
): NativeInteractiveCard | TExtra | null {
  if (!jsonBody || jsonBody.length > MAX_VISUAL_CARD_JSON_CHARS) return null;
  try {
    const parsed: unknown = JSON.parse(jsonBody);
    if (
      jsonBody.length > MAX_CARD_JSON_CHARS &&
      !(isPlainRecord(parsed) && parsed.kind === 'visual')
    ) {
      return null;
    }
    return extraKinds
      ? validateInteractiveCard(parsed, extraKinds)
      : validateInteractiveCard(parsed);
  } catch {
    return null;
  }
}

const FENCE_AFTER_PREFIX_RE = /^(`{3,}|~{3,})([^\r\n]*)$/;

/**
 * Strip optional Markdown indentation, blockquote (`>`), and list-item (`- `, `* `, `+ `, `1. `,
 * `1) `) prefixes in O(n) time without backtracking. Returns the remainder and whether any
 * container marker or deep indentation (4+ spaces / tab) was consumed.
 */
function stripMarkdownContainerPrefix(line: string): { rest: string; nested: boolean } {
  let index = 0;
  let nested = false;
  let leadingSpaces = 0;

  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
    if (line[index] === '\t') {
      nested = true;
    } else {
      leadingSpaces += 1;
      if (leadingSpaces > 3) nested = true;
    }
    index += 1;
  }

  while (index < line.length) {
    const ch = line[index];
    if (ch === '>') {
      nested = true;
      index += 1;
      while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
        index += 1;
      }
      continue;
    }
    if (
      (ch === '-' || ch === '*' || ch === '+') &&
      index + 1 < line.length &&
      (line[index + 1] === ' ' || line[index + 1] === '\t')
    ) {
      nested = true;
      index += 1;
      while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
        index += 1;
      }
      continue;
    }
    if (ch !== undefined && ch >= '0' && ch <= '9') {
      let digits = index;
      while (
        digits < line.length &&
        line[digits]! >= '0' &&
        line[digits]! <= '9' &&
        digits - index < 9
      ) {
        digits += 1;
      }
      if (
        digits > index &&
        digits + 1 < line.length &&
        (line[digits] === '.' || line[digits] === ')') &&
        (line[digits + 1] === ' ' || line[digits + 1] === '\t')
      ) {
        nested = true;
        index = digits + 1;
        while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
          index += 1;
        }
        continue;
      }
    }
    break;
  }

  return { rest: line.slice(index), nested };
}

function isClosingFence(
  lineContent: string,
  fenceChar: '`' | '~',
  minLen: number,
  allowNestedPrefix: boolean,
): boolean {
  let index = 0;
  let leadingSpaces = 0;
  while (index < lineContent.length) {
    const ch = lineContent[index];
    if (ch === ' ') {
      if (!allowNestedPrefix && leadingSpaces >= 3) break;
      leadingSpaces += 1;
      index += 1;
    } else if (allowNestedPrefix && (ch === '\t' || ch === '>')) {
      index += 1;
    } else {
      break;
    }
  }
  let count = 0;
  while (index < lineContent.length && lineContent[index] === fenceChar) {
    index += 1;
    count += 1;
  }
  if (count < minLen) return false;
  while (index < lineContent.length) {
    const ch = lineContent[index];
    if (ch !== ' ' && ch !== '\t') return false;
    index += 1;
  }
  return true;
}

/**
 * Parse assistant message text into ordered markdown and interactive card segments.
 * Only closed ```` ```farmslot-card ```` fences with valid JSON payloads become card segments.
 * Unclosed streaming fences, malformed JSON, and invalid schemas safely remain plain markdown.
 */
export function parseInteractiveCards(
  text: string,
): InteractiveCardSegment<NativeInteractiveCard>[];
export function parseInteractiveCards<TExtra extends InteractiveCardEnvelope>(
  text: string,
  extraKinds: readonly InteractiveCardKindSpec<TExtra>[],
): InteractiveCardSegment<NativeInteractiveCard | TExtra>[];
export function parseInteractiveCards<TExtra extends InteractiveCardEnvelope = never>(
  text: string,
  extraKinds?: readonly InteractiveCardKindSpec<TExtra>[],
): InteractiveCardSegment<NativeInteractiveCard | TExtra>[] {
  if (!text) return [];
  if (!text.includes(INTERACTIVE_CARD_FENCE_TAG)) {
    return [{ type: 'markdown', text }];
  }

  const segments: InteractiveCardSegment<NativeInteractiveCard | TExtra>[] = [];
  let mdStart = 0;
  let cardIndex = 0;
  let pos = 0;

  type FenceState =
    | { kind: 'none' }
    | { kind: 'other'; fenceChar: '`' | '~'; fenceLen: number; nested: boolean }
    | { kind: 'card'; fenceLen: number; blockStart: number; bodyStart: number };

  let fence: FenceState = { kind: 'none' };

  while (pos < text.length) {
    const lineStart = pos;
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    const rawLine =
      nl === -1
        ? text.slice(lineStart)
        : text[nl - 1] === '\r'
          ? text.slice(lineStart, nl - 1)
          : text.slice(lineStart, nl);
    pos = lineEnd;

    if (fence.kind === 'none') {
      const { rest, nested } = stripMarkdownContainerPrefix(rawLine);
      const match = FENCE_AFTER_PREFIX_RE.exec(rest);
      if (!match) continue;
      const marker = match[1]!;
      const info = match[2]!.trim();
      const fenceChar = marker[0] as '`' | '~';
      if (fenceChar === '`' && info.includes('`')) continue;
      if (!nested && fenceChar === '`' && info === INTERACTIVE_CARD_FENCE_TAG) {
        fence = {
          kind: 'card',
          fenceLen: marker.length,
          blockStart: lineStart,
          bodyStart: lineEnd,
        };
      } else {
        fence = {
          kind: 'other',
          fenceChar,
          fenceLen: marker.length,
          nested,
        };
      }
      continue;
    }

    if (fence.kind === 'other') {
      if (isClosingFence(rawLine, fence.fenceChar, fence.fenceLen, fence.nested)) {
        fence = { kind: 'none' };
      }
      continue;
    }

    // Inside a farmslot-card fence.
    if (isClosingFence(rawLine, '`', fence.fenceLen, false)) {
      const body = text.slice(fence.bodyStart, lineStart);
      const card = extraKinds
        ? parseInteractiveCardBlock(body, extraKinds)
        : parseInteractiveCardBlock(body);
      if (card) {
        const before = text.slice(mdStart, fence.blockStart);
        if (before.trim().length > 0) {
          const cleaned =
            cardIndex > 0
              ? before.replace(/^(?:\r?\n)+/, '').replace(/\s+$/, '')
              : before.replace(/\s+$/, '');
          segments.push({ type: 'markdown', text: cleaned });
        }
        segments.push({ type: 'card', card, index: cardIndex });
        cardIndex += 1;
        mdStart = lineEnd;
      }
      fence = { kind: 'none' };
    }
  }

  if (cardIndex === 0) {
    return [{ type: 'markdown', text }];
  }

  const tail = text.slice(mdStart);
  if (tail.trim().length > 0) {
    segments.push({ type: 'markdown', text: tail.replace(/^(?:\r?\n)+/, '') });
  }

  return segments;
}

/** True when the message contains at least one valid closed interactive card block. */
export function hasInteractiveCards(text: string): boolean {
  if (!text || !text.includes(INTERACTIVE_CARD_FENCE_TAG)) return false;
  return parseInteractiveCards(text).some((segment) => segment.type === 'card');
}

/**
 * Derive a card's current lifecycle phase from its explicit receipt (if any) and whether a later
 * operator turn or newer interactive card has superseded it in the conversation.
 */
export function deriveInteractiveCardPhase(input: {
  receipt?: InteractiveCardReceipt;
  superseded?: boolean;
}): InteractiveCardPhase {
  if (input.receipt) return input.receipt.phase;
  if (input.superseded) return 'replaced';
  return 'open';
}

export interface QueuedCardCommandLike {
  commandId: string;
  state: string;
  submitted: boolean;
  accepted: boolean;
  outcome?: string;
}

export interface QueuedCardEventLike {
  type: string;
  commandId?: string;
}

/**
 * Reconcile a `queued` card receipt against session command receipts and transcript events:
 * - Returns `undefined` (unlocking the card back to `open`) if the queued command was cancelled or dropped.
 * - Promotes to `{ phase: 'submitted', summary }` once the command is submitted, accepted, or shown in the transcript.
 * - Otherwise keeps the `queued` receipt unchanged.
 */
export function reconcileQueuedCardReceipt(
  receipt: InteractiveCardReceipt,
  commands: readonly QueuedCardCommandLike[],
  events: readonly QueuedCardEventLike[],
): InteractiveCardReceipt | undefined {
  if (receipt.phase !== 'queued') return receipt;
  const match = commands.find((item) => item.commandId === receipt.commandId);
  if (match && (match.outcome === 'cancelled' || (match.state === 'failed' && !match.submitted))) {
    return undefined;
  }
  const shown = events.some(
    (event) => event.type === 'command.submitted' && event.commandId === receipt.commandId,
  );
  if (shown || match?.submitted || match?.accepted) {
    return { phase: 'submitted', summary: receipt.summary };
  }
  return receipt;
}

/**
 * Identify assistant timeline entry keys whose unsubmitted interactive cards have been superseded
 * by a later user message or a later assistant message containing a valid interactive card.
 */
export function resolveSupersededCardEntryKeys(
  entries: ReadonlyArray<{ key: number; kind: string; text: string }>,
): Set<number> {
  const superseded = new Set<number>();
  let seenLaterTurnOrCard = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.kind === 'assistant' && hasInteractiveCards(entry.text)) {
      if (seenLaterTurnOrCard) {
        superseded.add(entry.key);
      }
      seenLaterTurnOrCard = true;
    } else if (entry.kind === 'user') {
      seenLaterTurnOrCard = true;
    }
  }
  return superseded;
}

function lookupChoiceAnswer(
  answers: Readonly<Record<string, readonly string[]>> | ReadonlyMap<string, readonly string[]>,
  questionId: string,
): readonly string[] | undefined {
  if (answers instanceof Map) {
    return answers.get(questionId);
  }
  const record = answers as Readonly<Record<string, readonly string[]>>;
  return Object.hasOwn(record, questionId) ? record[questionId] : undefined;
}

/** Format an operator's choice-card submission as a concise, unambiguous reply for the native session. */
export function formatChoiceCardReply(
  card: InteractiveChoiceCard,
  answers: Readonly<Record<string, readonly string[]>> | ReadonlyMap<string, readonly string[]>,
): string {
  const lines: string[] = [`Selection — ${card.title}`];
  for (const question of card.questions) {
    const selected = (lookupChoiceAnswer(answers, question.id) ?? [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (selected.length === 0) continue;
    lines.push(`- ${question.prompt}: ${selected.join(', ')}`);
  }
  return lines.join('\n');
}

/** Format an operator's dispatch-card confirmation as a concise reply for the native session. */
export function formatDispatchCardReply(
  card: InteractiveDispatchCard,
  selection: InteractiveDispatchSelection,
): string {
  const fields: Array<[string, string | undefined]> = [
    ['Project', selection.project],
    ['Task', selection.task],
    ['Flow', selection.flow],
    ['Runner', selection.runner],
    ['Model', selection.model],
    ['Effort', selection.effort],
    ['Machine', selection.machine],
    ['Slot', selection.slot],
    ['Note', selection.note],
  ];
  const lines = fields
    .map(([label, value]) => [label, value?.trim()] as const)
    .filter((entry): entry is readonly [string, string] => Boolean(entry[1]))
    .map(([label, value]) => `- ${label}: ${value}`);

  if (lines.length === 0) {
    return `Dispatch settings — ${card.title}: Confirmed defaults`;
  }
  return [`Dispatch settings — ${card.title}`, ...lines].join('\n');
}

/** Format an operator's review-gate action choice as a structured reply (never silently merges/publishes). */
export function formatReviewGateCardReply(
  card: InteractiveReviewGateCard,
  decision: { actionId: string; actionLabel?: string; note?: string },
): string {
  const matched = card.actions.find((action) => action.id === decision.actionId);
  const title = sanitizeSingleLineReplyField(card.title);
  const actionId = sanitizeSingleLineReplyField(decision.actionId);
  const label = sanitizeSingleLineReplyField(
    decision.actionLabel?.trim() || matched?.label || decision.actionId,
  );
  const effectiveDecisionId =
    card.decisionId ??
    card.media?.find((item) => item.decisionId)?.decisionId ??
    (card.openTarget?.view === 'run' && card.openTarget.runId === card.runId
      ? card.openTarget.decisionId
      : undefined);
  const effectiveBundleDigest =
    card.bundleDigest ??
    card.media?.find((item) => item.bundleDigest)?.bundleDigest ??
    (card.openTarget?.view === 'run' && card.openTarget.runId === card.runId
      ? card.openTarget.bundleDigest
      : undefined);
  const lines = [`Review gate — ${title} (${card.runId})`, `- Decision: ${label} (${actionId})`];
  if (effectiveDecisionId)
    lines.push(`- Decision ID: ${sanitizeSingleLineReplyField(effectiveDecisionId)}`);
  if (effectiveBundleDigest)
    lines.push(`- Bundle: ${sanitizeSingleLineReplyField(effectiveBundleDigest)}`);
  const note = decision.note?.trim();
  if (note) lines.push(`- Note: ${note}`);
  return lines.join('\n');
}

/** Format an operator's confirm-card response as a structured reply for the native session. */
export function formatConfirmCardReply(
  card: InteractiveConfirmCard,
  decision: { decision: 'confirm' | 'cancel'; note?: string },
): string {
  const { confirmText, cancelText } = resolveConfirmCardLabels(card);
  const title = sanitizeSingleLineReplyField(card.title);
  const label = sanitizeSingleLineReplyField(
    decision.decision === 'confirm' ? confirmText : cancelText,
  );
  const status = decision.decision === 'confirm' ? 'Confirmed' : 'Cancelled';
  const lines = [`Confirmation — ${title}`, `- Decision: ${status} (${label})`];
  const note = decision.note?.trim();
  if (note) lines.push(`- Note: ${note}`);
  return lines.join('\n');
}

export type InteractiveCardResponsePayload =
  | {
      card: InteractiveChoiceCard;
      answers: Readonly<Record<string, readonly string[]>> | ReadonlyMap<string, readonly string[]>;
    }
  | {
      card: InteractiveDispatchCard;
      selection: InteractiveDispatchSelection;
    }
  | {
      card: InteractiveReviewGateCard;
      actionId: string;
      actionLabel?: string;
      note?: string;
    }
  | {
      card: InteractiveConfirmCard;
      decision: 'confirm' | 'cancel';
      note?: string;
    };

/** Format any interactive response card decision into a concise operator reply for the native session. */
export function formatInteractiveCardResponse(response: InteractiveCardResponsePayload): string {
  if ('answers' in response) {
    return formatChoiceCardReply(response.card, response.answers);
  }
  if ('selection' in response) {
    return formatDispatchCardReply(response.card, response.selection);
  }
  if ('actionId' in response) {
    return formatReviewGateCardReply(response.card, {
      actionId: response.actionId,
      actionLabel: response.actionLabel,
      note: response.note,
    });
  }
  return formatConfirmCardReply(response.card, {
    decision: response.decision,
    note: response.note,
  });
}

/** Resolve a typed semantic card target into a Command Center (Web & Desktop) hash route. */
export function resolveCommandCenterCardTarget(target: InteractiveCardTarget): string {
  switch (target.view) {
    case 'run': {
      const base = `#run/${encodeURIComponent(target.runId)}`;
      const params = new URLSearchParams();
      if (target.tab === 'evidence') {
        params.set('panel', 'evidence');
        params.set('tab', 'evidence');
      } else if (target.tab === 'timeline') {
        params.set('panel', 'timeline');
      } else if (target.tab === 'diff') {
        params.set('tab', 'diff');
      }
      if (target.decisionId) params.set('snapshotDecision', target.decisionId);
      if (target.bundleDigest) params.set('snapshotBundle', target.bundleDigest);
      const query = params.toString();
      return query ? `${base}?${query}` : base;
    }
    case 'slot': {
      if (target.tab === 'terminal') {
        return `#terminal/${encodeURIComponent(target.slotId)}`;
      }
      if (target.tab === 'diff') {
        return `#slot/${encodeURIComponent(target.slotId)}?tab=diff`;
      }
      return `#slot/${encodeURIComponent(target.slotId)}`;
    }
    case 'devices': {
      if (!target.panes?.length) return '#devices';
      const params = new URLSearchParams();
      for (const pane of target.panes) params.append('devicePanes', pane);
      return `#devices?${params.toString()}`;
    }
    case 'pr': {
      const params = new URLSearchParams();
      if (target.repo) params.set('repo', target.repo);
      if (target.number !== undefined) params.set('pr', String(target.number));
      const query = params.toString();
      return query ? `#prs?${query}` : '#prs';
    }
    case 'backlog': {
      return target.itemId ? `#backlog?item=${encodeURIComponent(target.itemId)}` : '#backlog';
    }
    case 'settings':
      return '#config';
  }
}

/** Resolve a typed semantic card target into a Companion (iOS & Android) Expo Router route. */
export function resolveCompanionCardTarget(target: InteractiveCardTarget): CompanionCardRoute {
  switch (target.view) {
    case 'run': {
      const id = encodeURIComponent(target.runId);
      const params: Record<string, string> = {};
      if (target.decisionId) {
        params.evidenceDecision = target.decisionId;
        if (target.tab === 'evidence') {
          params.recipeRun = 'decision-evidence';
        }
      }
      if (target.bundleDigest) {
        params.bundleDigest = target.bundleDigest;
      }
      const withParams = (pathname: string): CompanionCardRoute => ({
        pathname,
        ...(Object.keys(params).length > 0 ? { params } : {}),
      });
      if (target.tab === 'evidence') return withParams(`/workspace/run/${id}/evidence`);
      if (target.tab === 'timeline') return withParams(`/workspace/run/${id}/timeline`);
      if (target.tab === 'diff') return withParams(`/workspace/run/${id}/diff`);
      return withParams(`/run/${id}`);
    }
    case 'slot': {
      const id = encodeURIComponent(target.slotId);
      if (target.tab === 'terminal') return { pathname: `/terminal/${id}` };
      if (target.tab === 'diff') return { pathname: `/workspace/slot/${id}/diff` };
      return { pathname: `/slot/${id}` };
    }
    case 'devices': {
      return { pathname: '/(tabs)/fleet' };
    }
    case 'pr': {
      const params: Record<string, string> = {};
      if (target.repo) params.repo = target.repo;
      if (target.number !== undefined) params.pr = String(target.number);
      return {
        pathname: '/(tabs)/prs',
        ...(Object.keys(params).length > 0 ? { params } : {}),
      };
    }
    case 'backlog': {
      return target.itemId
        ? { pathname: `/backlog/${encodeURIComponent(target.itemId)}` }
        : { pathname: '/(tabs)/backlog' };
    }
    case 'settings':
      return { pathname: '/(tabs)/settings' };
  }
}
