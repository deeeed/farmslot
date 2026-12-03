// chat-interactive-cards.ts — Rich bordered `@earendil-works/pi-tui` components for all 8 ADR-073
// `farmslot-card` kinds, visual HTML export via `buildVisualCardSrcDoc`, OSC-8 hyperlinks,
// and Command Center-compatible structured reply formatting.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  type Component,
  hyperlink,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';

import {
  buildVisualCardSrcDoc,
  formatChoiceCardReply,
  formatConfirmCardReply,
  formatDispatchCardReply,
  formatReviewGateCardReply,
  type InteractiveCardLink,
  type InteractiveCardPhase,
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveChoiceCard,
  type InteractiveConfirmCard,
  type InteractiveDiffCard,
  type InteractiveDispatchCard,
  type InteractiveDispatchSelection,
  type InteractiveMediaCard,
  type InteractiveMediaItem,
  type InteractiveNavigateCard,
  type InteractiveReviewGateAction,
  type InteractiveReviewGateCard,
  type InteractiveVisualCard,
  type NativeInteractiveCard,
  resolveCommandCenterCardTarget,
  resolveConfirmCardLabels,
  VISUAL_CARD_DEFAULT_HEIGHT,
  type VisualCardTheme,
} from '@farmslot/protocol';

import { sanitizeTerminalText } from '../commands/chat-model.js';

import { ansi } from './chat-pi-tui-components.js';

export type OpenExternalResult = { ok: true } | { ok: false; error: string };
export type OpenExternalFn = (target: string) => Promise<OpenExternalResult>;

export interface ExportedVisualCard {
  dir: string;
  filePath: string;
  fileUrl: string;
  html: string;
  htmlHash: string;
}

export interface VisualCardExportStore {
  getDir(): string | undefined;
  exportCard(
    card: InteractiveVisualCard,
    options?: { cardKey?: string; theme?: VisualCardTheme; nonce?: string },
  ): ExportedVisualCard;
  dispose(): void;
}

export interface FlattenedChoiceOption {
  index: number;
  questionId: string;
  questionPrompt: string;
  multiSelect: boolean;
  label: string;
  description?: string;
  badge?: string;
  recommended?: boolean;
}

export type ChatCardUiAction =
  | { type: 'choice-option'; optionIndex: number }
  | { type: 'choice-submit' }
  | { type: 'confirm'; decision: 'confirm' | 'cancel' }
  | { type: 'dispatch'; decision: 'dispatch' | 'dismiss' }
  | { type: 'review-gate'; actionId: string; actionLabel: string }
  | { type: 'diff-toggle' }
  | { type: 'visual-open' }
  | { type: 'media-open'; url: string; label: string; itemIndex?: number }
  | { type: 'navigate-open'; url: string; label: string; linkIndex: number };

export interface ChatInteractiveCardProps {
  card: NativeInteractiveCard;
  cardKey: string;
  phase: InteractiveCardPhase;
  receipt?: InteractiveCardReceipt;
  isActive: boolean;
  /** True when the user explicitly entered Card Focus mode (`Ctrl+K` / `Tab`) for this card. */
  isFocused?: boolean;
  gatewayUrl: string;
  selectedOptions?: ReadonlyMap<string, readonly string[]>;
  diffExpanded?: boolean;
  visualExport?: Pick<ExportedVisualCard, 'filePath' | 'fileUrl'>;
  onAction?: (action: ChatCardUiAction) => void;
}

interface HitZone {
  startY: number;
  endY: number;
  startX?: number;
  endX?: number;
  action: ChatCardUiAction;
}

const VISUAL_DIR_PREFIX = 'farmslot-visual-';

/** Hash visual HTML content to detect changes and generate stable temp filenames. */
export function hashVisualHtml(html: string): string {
  return createHash('sha256').update(html, 'utf8').digest('hex').slice(0, 12);
}

/** Build a safe ASCII filename slug from a card id or title. */
function safeVisualSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return cleaned || 'visual-card';
}

function createPrivateVisualDir(parentDir?: string): string {
  const parent = parentDir ?? tmpdir();
  if (parentDir) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const privateDir = mkdtempSync(join(parent, VISUAL_DIR_PREFIX));
  try {
    chmodSync(privateDir, 0o700);
  } catch {
    // Best-effort on platforms/filesystems without POSIX chmod semantics.
  }
  return privateDir;
}

function writeVisualHtmlExclusive(
  dir: string,
  slug: string,
  htmlHash: string,
  doc: string,
  uniqueToken: string,
): string {
  const filePath = join(dir, `${slug}-${htmlHash}-${uniqueToken}.html`);
  writeFileSync(filePath, doc, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
  return filePath;
}

/**
 * Per-process private temp-directory store for exported Lavish `visual` cards.
 * Uses `mkdtempSync` (`0700`), writes every export exclusively (`flag: 'wx'`, `0600`) with a
 * monotonic unique counter so it never follows symlinks or overwrites, and removes the directory
 * cleanly on `dispose()`.
 */
export function createVisualCardExportStore(parentDir?: string): VisualCardExportStore {
  let privateDir: string | undefined;
  let counter = 0;

  return {
    getDir(): string | undefined {
      return privateDir;
    },
    exportCard(
      card: InteractiveVisualCard,
      options: { cardKey?: string; theme?: VisualCardTheme; nonce?: string } = {},
    ): ExportedVisualCard {
      if (!privateDir) {
        privateDir = createPrivateVisualDir(parentDir);
      }
      const cardId = card.id ?? options.cardKey ?? 'visual-card';
      const htmlHash = hashVisualHtml(`${cardId}:${card.html}`);
      const slug = safeVisualSlug(card.id ?? card.title);
      const doc = buildVisualCardSrcDoc({
        html: card.html,
        cardId,
        annotatable: card.annotatable,
        theme: options.theme ?? 'dark',
        ...(options.nonce ? { nonce: options.nonce } : {}),
      });
      counter += 1;
      const filePath = writeVisualHtmlExclusive(privateDir, slug, htmlHash, doc, String(counter));
      return {
        dir: privateDir,
        filePath,
        fileUrl: pathToFileURL(filePath).href,
        html: doc,
        htmlHash,
      };
    },
    dispose(): void {
      if (!privateDir) return;
      const toRemove = privateDir;
      privateDir = undefined;
      try {
        rmSync(toRemove, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on process/TUI exit.
      }
    },
  };
}

/**
 * Generate a sanitized, standalone offline HTML5 document for a Lavish `visual` card using
 * `@farmslot/protocol`'s `buildVisualCardSrcDoc(...)` and write it exclusively (`flag: 'wx'`,
 * `0600` permissions) inside a private `0700` temp directory created via `mkdtempSync`.
 */
export function exportVisualCardHtml(
  card: InteractiveVisualCard,
  options: { cardKey?: string; dir?: string; theme?: VisualCardTheme; nonce?: string } = {},
): ExportedVisualCard {
  const dir = createPrivateVisualDir(options.dir);
  const cardId = card.id ?? options.cardKey ?? 'visual-card';
  const htmlHash = hashVisualHtml(`${cardId}:${card.html}`);
  const slug = safeVisualSlug(card.id ?? card.title);

  const doc = buildVisualCardSrcDoc({
    html: card.html,
    cardId,
    annotatable: card.annotatable,
    theme: options.theme ?? 'dark',
    ...(options.nonce ? { nonce: options.nonce } : {}),
  });

  const uniqueToken = randomBytes(4).toString('hex');
  const filePath = writeVisualHtmlExclusive(dir, slug, htmlHash, doc, uniqueToken);

  return {
    dir,
    filePath,
    fileUrl: pathToFileURL(filePath).href,
    html: doc,
    htmlHash,
  };
}

/** Resolve the platform-native command and argv to open a file or URL without invoking a shell. */
export function resolveBrowserOpenCommand(
  target: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === 'darwin') {
    return { command: 'open', args: [target] };
  }
  if (platform === 'win32') {
    // Use rundll32 directly instead of `cmd /c start` so `&` in query strings can never inject commands.
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', target] };
  }
  return { command: 'xdg-open', args: [target] };
}

/** Launch a local HTML file or HTTP URL in the system browser without spawning a shell. */
export function launchUrlOrPathInBrowser(
  target: string,
  platform: NodeJS.Platform = process.platform,
): Promise<OpenExternalResult> {
  return new Promise((resolve) => {
    const { command, args } = resolveBrowserOpenCommand(target, platform);
    let settled = false;
    const finish = (result: OpenExternalResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
      });
      child.once('error', (err) => {
        finish({ ok: false, error: err.message });
      });
      child.once('spawn', () => {
        child.unref();
        finish({ ok: true });
      });
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Convert a gateway WebSocket URL (`ws://` / `wss://`) into its HTTP(S) base origin. */
export function resolveGatewayHttpBase(gatewayUrl: string): string {
  const trimmed = gatewayUrl.trim();
  if (!trimmed) return 'http://127.0.0.1:7801';
  try {
    const parsed = new URL(trimmed);
    const protocol =
      parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
    return `${protocol}//${parsed.host}`;
  } catch {
    return trimmed
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/+$/, '');
  }
}

/** Resolve a semantic Farmslot navigation target to a clickable Command Center URL. */
export function resolveCardTargetUrl(gatewayUrl: string, target: InteractiveCardTarget): string {
  const base = resolveGatewayHttpBase(gatewayUrl).replace(/\/+$/, '');
  const hash = resolveCommandCenterCardTarget(target);
  return `${base}/${hash}`;
}

/** Extract run pinning scope (`bundleDigest` / `decisionId`) from a media card's `openTarget`. */
export function resolveMediaCardScope(
  card: Pick<InteractiveMediaCard, 'openTarget'>,
): { bundleDigest?: string; decisionId?: string } | undefined {
  if (card.openTarget?.view !== 'run') return undefined;
  return {
    ...(card.openTarget.bundleDigest ? { bundleDigest: card.openTarget.bundleDigest } : {}),
    ...(card.openTarget.decisionId ? { decisionId: card.openTarget.decisionId } : {}),
  };
}

/** Resolve an interactive media item to its gateway artifact HTTP URL. */
export function resolveMediaItemUrl(
  gatewayUrl: string,
  item: InteractiveMediaItem,
  scope?: { bundleDigest?: string; decisionId?: string },
): string {
  const base = resolveGatewayHttpBase(gatewayUrl).replace(/\/+$/, '');
  const bundleDigest = item.bundleDigest ?? scope?.bundleDigest;
  const decisionId = item.decisionId ?? scope?.decisionId;
  const params = new URLSearchParams({
    runId: item.runId,
    path: item.artifactPath,
    recipeRunId: 'current-artifacts',
  });
  if (bundleDigest) params.set('bundleDigest', bundleDigest);
  if (decisionId) params.set('decisionId', decisionId);
  if (item.sha256) params.set('v', item.sha256);
  return `${base}/api/run-artifact?${params.toString()}`;
}

/** Flatten all options across a `choice` card's questions into sequential 1-based indices. */
export function flattenChoiceOptions(card: InteractiveChoiceCard): FlattenedChoiceOption[] {
  const out: FlattenedChoiceOption[] = [];
  let idx = 1;
  for (const question of card.questions) {
    for (const opt of question.options) {
      out.push({
        index: idx++,
        questionId: question.id,
        questionPrompt: question.prompt,
        multiSelect: Boolean(question.multiSelect),
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
        ...(opt.badge ? { badge: opt.badge } : {}),
        ...(opt.recommended ? { recommended: true } : {}),
      });
    }
  }
  return out;
}

/** True when a `choice` card can submit immediately on a single option pick. */
export function isInstantChoiceCard(card: InteractiveChoiceCard): boolean {
  return card.questions.length === 1 && !card.questions[0]?.multiSelect;
}

/** True when every question on a `choice` card has at least one selected option. */
export function canSubmitChoiceCard(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]>,
): boolean {
  return card.questions.every((q) => (answers.get(q.id)?.length ?? 0) > 0);
}

/** Format a `choice` card submission using the exact Command Center protocol formatter. */
export function formatChoiceCardSubmission(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>>,
): { replyText: string; summary: string } {
  const replyText = formatChoiceCardReply(card, answers);
  const parts: string[] = [];
  for (const question of card.questions) {
    const picked: readonly string[] =
      answers instanceof Map
        ? (answers.get(question.id) ?? [])
        : ((answers as Readonly<Record<string, readonly string[]>>)[question.id] ?? []);
    const cleaned = picked.map((item) => item.trim()).filter(Boolean);
    if (cleaned.length > 0) parts.push(cleaned.join(', '));
  }
  return { replyText, summary: parts.join(' · ') || 'Submitted' };
}

/** Format a `confirm` card submission using the exact Command Center protocol formatter. */
export function formatConfirmCardSubmission(
  card: InteractiveConfirmCard,
  decision: 'confirm' | 'cancel',
  note?: string,
): { replyText: string; summary: string } {
  const replyText = formatConfirmCardReply(card, {
    decision,
    ...(note?.trim() ? { note: note.trim() } : {}),
  });
  const { confirmText, cancelText } = resolveConfirmCardLabels(card);
  const label = decision === 'confirm' ? confirmText : cancelText;
  return { replyText, summary: note?.trim() ? `${label} · ${note.trim()}` : label };
}

/** Format a `dispatch` card submission using the exact Command Center protocol formatter. */
export function formatDispatchCardSubmission(
  card: InteractiveDispatchCard,
  note?: string,
): { replyText: string; summary: string } {
  const selection: InteractiveDispatchSelection = {
    ...(card.project ? { project: card.project } : {}),
    ...(card.task ? { task: card.task } : {}),
    ...(card.flow ? { flow: card.flow } : {}),
    ...(card.machine ? { machine: card.machine } : {}),
    ...(card.slot ? { slot: card.slot } : {}),
    ...(card.runner ? { runner: card.runner } : {}),
    ...(card.model ? { model: card.model } : {}),
    ...(card.effort ? { effort: card.effort } : {}),
    ...(note?.trim() ? { note: note.trim() } : {}),
  };
  const replyText = formatDispatchCardReply(card, selection);
  const summaryParts = [
    selection.project,
    selection.task,
    selection.flow,
    [selection.runner, selection.model, selection.effort].filter(Boolean).join(' / '),
    selection.slot || selection.machine,
  ].filter(Boolean);
  return { replyText, summary: summaryParts.join(' · ') || 'Confirmed defaults' };
}

/** Format a `review-gate` card submission using the exact Command Center protocol formatter. */
export function formatReviewGateCardSubmission(
  card: InteractiveReviewGateCard,
  actionId: string,
  actionLabel?: string,
  note?: string,
): { replyText: string; summary: string } {
  const matched = card.actions.find((a) => a.id === actionId);
  const resolvedLabel = actionLabel?.trim() || matched?.label || actionId;
  const replyText = formatReviewGateCardReply(card, {
    actionId,
    actionLabel: resolvedLabel,
    ...(note?.trim() ? { note: note.trim() } : {}),
  });
  return {
    replyText,
    summary: note?.trim() ? `${resolvedLabel} · ${note.trim()}` : resolvedLabel,
  };
}

/** Pick the primary/approve action and danger/request-changes action for review-gate shortcuts. */
export function resolveReviewGateShortcutActions(card: InteractiveReviewGateCard): {
  approveAction?: InteractiveReviewGateAction;
  rejectAction?: InteractiveReviewGateAction;
} {
  const approveAction =
    card.actions.find((a) => a.tone === 'primary') ??
    card.actions.find((a) => /approve|accept|ship|merge|pass/i.test(`${a.id} ${a.label}`)) ??
    card.actions[0];
  const rejectAction =
    card.actions.find((a) => a.tone === 'danger' && a.id !== approveAction?.id) ??
    card.actions.find(
      (a) =>
        a.id !== approveAction?.id &&
        /request|change|reject|deny|rework|block|fail/i.test(`${a.id} ${a.label}`),
    ) ??
    (card.actions.length > 1 && card.actions[1]?.id !== approveAction?.id
      ? card.actions[1]
      : undefined);
  return {
    ...(approveAction ? { approveAction } : {}),
    ...(rejectAction ? { rejectAction } : {}),
  };
}

/** True for card kinds that expect an operator decision reply in chat. */
export function isActionableReplyCard(card: NativeInteractiveCard): boolean {
  return (
    card.kind === 'choice' ||
    card.kind === 'confirm' ||
    card.kind === 'dispatch' ||
    card.kind === 'review-gate'
  );
}

function styledOsc8Link(label: string, url: string): string {
  return hyperlink(ansi.cyan(ansi.underline(sanitizeTerminalText(label))), url);
}

function cardBorderStyle(
  card: NativeInteractiveCard,
  phase: InteractiveCardPhase,
  isActive: boolean,
): (t: string) => string {
  if (phase === 'submitted' || phase === 'dispatched') return ansi.green;
  if (phase === 'queued' || phase === 'dispatching') return ansi.yellow;
  if (phase === 'dismissed' || phase === 'replaced') return ansi.gray;
  switch (card.kind) {
    case 'confirm':
      return card.severity === 'destructive'
        ? ansi.red
        : card.severity === 'warning'
          ? ansi.yellow
          : isActive
            ? ansi.cyan
            : ansi.blue;
    case 'review-gate':
      return isActive ? ansi.yellow : ansi.gray;
    case 'dispatch':
    case 'visual':
      return ansi.magenta;
    case 'diff':
    case 'navigate':
      return ansi.blue;
    case 'choice':
    case 'media':
    default:
      return isActive ? ansi.cyan : ansi.blue;
  }
}

function cardKindBadge(card: NativeInteractiveCard): string {
  switch (card.kind) {
    case 'choice':
      return ansi.boldCyan('[CHOICE]');
    case 'confirm':
      return card.severity === 'destructive'
        ? ansi.boldRed('[CONFIRM · DESTRUCTIVE]')
        : card.severity === 'warning'
          ? ansi.boldYellow('[CONFIRM · WARNING]')
          : ansi.boldCyan('[CONFIRM]');
    case 'dispatch':
      return ansi.boldMagenta('[DISPATCH]');
    case 'review-gate':
      return ansi.boldYellow('[REVIEW-GATE]');
    case 'diff':
      return ansi.boldCyan('[DIFF]');
    case 'visual':
      return ansi.boldMagenta('[VISUAL]');
    case 'media':
      return ansi.boldCyan('[MEDIA]');
    case 'navigate':
      return ansi.boldCyan('[NAVIGATE]');
  }
}

function phaseBadge(
  card: NativeInteractiveCard,
  phase: InteractiveCardPhase,
  receipt: InteractiveCardReceipt | undefined,
  isActive: boolean,
  isFocused: boolean,
): string {
  if (phase === 'submitted' && receipt?.phase === 'submitted') {
    return ansi.green(`✓ ${sanitizeTerminalText(receipt.summary)}`);
  }
  if (phase === 'queued' && receipt?.phase === 'queued') {
    return ansi.yellow(`◷ queued: ${sanitizeTerminalText(receipt.summary)}`);
  }
  if (phase === 'dispatched' && receipt?.phase === 'dispatched') {
    return ansi.green(`✓ dispatched ${sanitizeTerminalText(receipt.runId)}`);
  }
  if (phase === 'dismissed') return ansi.dim('dismissed');
  if (phase === 'replaced') return ansi.dim('replaced');
  if (isActive && isFocused) return ansi.inverse(' CARD FOCUS · Esc to type ');
  if (isActive && isActionableReplyCard(card)) return ansi.boldCyan('ACTIVE');
  return '';
}

function styleDiffSnippetLine(rawLine: string): string {
  const safe = sanitizeTerminalText(rawLine);
  if (safe.startsWith('@@')) return ansi.cyan(safe);
  if (safe.startsWith('+') && !safe.startsWith('+++')) return ansi.green(safe);
  if (safe.startsWith('-') && !safe.startsWith('---')) return ansi.red(safe);
  return ansi.dim(safe);
}

function styleClaimVerdict(verdict: string): string {
  switch (verdict) {
    case 'proven':
      return ansi.green('✓ proven');
    case 'awaiting-review':
      return ansi.yellow('◐ awaiting-review');
    case 'failed':
      return ansi.red('✗ failed');
    default:
      return ansi.dim(`○ ${sanitizeTerminalText(verdict)}`);
  }
}

/**
 * Rich rounded-border `pi-tui` component rendering any of the 8 ADR-073 `farmslot-card` kinds
 * with color styling, OSC-8 clickable hyperlinks, and left-click mouse hit zones.
 */
export class ChatInteractiveCardComponent implements Component {
  private props: ChatInteractiveCardProps;
  private hitZones: HitZone[] = [];

  constructor(props: ChatInteractiveCardProps) {
    this.props = props;
  }

  update(props: ChatInteractiveCardProps): void {
    this.props = props;
  }

  invalidate(): void {
    // Stateless render with freshly computed hit zones.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.props.onAction || this.hitZones.length === 0) return undefined;
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) {
      return undefined;
    }
    const hit = this.hitZones.find(
      (z) =>
        event.y >= z.startY &&
        event.y < z.endY &&
        (z.startX === undefined || event.x >= z.startX) &&
        (z.endX === undefined || event.x < z.endX),
    );
    if (!hit) return undefined;
    if (event.type === 'click') {
      this.props.onAction(hit.action);
    }
    return { handled: true, render: true };
  }

  render(width: number): string[] {
    this.hitZones = [];
    const safeTotalWidth = Math.max(0, Math.floor(width));
    if (safeTotalWidth === 0) return [];

    const { card, phase, receipt, isActive } = this.props;
    const isFocused = Boolean(this.props.isFocused && isActive && phase === 'open');
    const badge = cardKindBadge(card);
    const status = phaseBadge(card, phase, receipt, isActive, isFocused);

    // Ultra-narrow terminal fallback: avoid drawing borders wider than the viewport.
    if (safeTotalWidth < 12) {
      const compactLines = [
        `[${card.kind}]`,
        sanitizeTerminalText(card.title),
        ...(status ? [status] : []),
      ];
      return compactLines.map((line) => truncateToWidth(line, safeTotalWidth));
    }

    const indent = safeTotalWidth >= 30 ? '  ' : '';
    const boxWidth = safeTotalWidth - indent.length;
    const innerWidth = Math.max(1, boxWidth - 4);
    const border = isFocused ? ansi.boldYellow : cardBorderStyle(card, phase, isActive);
    const out: string[] = [];

    const pushWrapped = (
      rawLine: string,
      action?: ChatCardUiAction,
    ): { startY: number; endY: number } => {
      const startY = out.length;
      const wrapped = wrapTextWithAnsi(rawLine, innerWidth);
      for (const part of wrapped.length > 0 ? wrapped : ['']) {
        const safePart = visibleWidth(part) > innerWidth ? truncateToWidth(part, innerWidth) : part;
        const pad = Math.max(0, innerWidth - visibleWidth(safePart));
        out.push(`${indent}${border('│')} ${safePart}${' '.repeat(pad)} ${border('│')}`);
      }
      const endY = out.length;
      if (action) {
        this.hitZones.push({ startY, endY, action });
      }
      return { startY, endY };
    };

    const pushButtonRow = (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      separator = '   ',
    ): void => {
      if (buttons.length === 0) return;
      const combined = buttons.map((b) => b.text).join(separator);
      if (visibleWidth(combined) <= innerWidth) {
        const rowY = out.length;
        let cursorX = indent.length + 2; // indent + '│ '
        for (let i = 0; i < buttons.length; i += 1) {
          const btn = buttons[i]!;
          const btnWidth = visibleWidth(btn.text);
          if (btn.action) {
            this.hitZones.push({
              startY: rowY,
              endY: rowY + 1,
              startX: cursorX,
              endX: cursorX + btnWidth,
              action: btn.action,
            });
          }
          cursorX += btnWidth + visibleWidth(separator);
        }
        const pad = Math.max(0, innerWidth - visibleWidth(combined));
        out.push(`${indent}${border('│')} ${combined}${' '.repeat(pad)} ${border('│')}`);
        return;
      }
      // Narrow terminal fallback: stack each button on its own clickable row.
      for (const btn of buttons) {
        pushWrapped(btn.text, btn.action);
      }
    };

    const pushDivider = (): void => {
      out.push(`${indent}${border(`├${'─'.repeat(Math.max(0, boxWidth - 2))}┤`)}`);
    };

    // --- Top border with badge & phase ---
    const leftHeader = `─ ${badge} `;
    const rightHeader = status ? ` ${status} ─` : '';
    const dashBudget = boxWidth - 2 - visibleWidth(leftHeader) - visibleWidth(rightHeader);
    const candidateTop =
      dashBudget >= 1
        ? `${indent}${border('╭')}${border('─')} ${badge} ${border('─'.repeat(dashBudget))}${rightHeader ? ` ${status} ${border('─')}` : ''}${border('╮')}`
        : '';
    if (candidateTop && visibleWidth(candidateTop) <= safeTotalWidth) {
      out.push(candidateTop);
    } else {
      out.push(`${indent}${border(`╭${'─'.repeat(Math.max(0, boxWidth - 2))}╮`)}`);
      pushWrapped(status ? `${badge}  ${status}` : badge);
    }

    // --- Title & optional detail ---
    pushWrapped(ansi.bold(sanitizeTerminalText(card.title)));
    if (card.detail) {
      pushWrapped(ansi.dim(sanitizeTerminalText(card.detail)));
    }

    // --- Kind-specific body ---
    const canInteract = phase === 'open';
    switch (card.kind) {
      case 'choice':
        this.renderChoiceBody(card, canInteract, pushWrapped, pushButtonRow, pushDivider);
        break;
      case 'confirm':
        this.renderConfirmBody(card, canInteract, pushWrapped, pushButtonRow, pushDivider);
        break;
      case 'dispatch':
        this.renderDispatchBody(card, canInteract, pushWrapped, pushButtonRow, pushDivider);
        break;
      case 'review-gate':
        this.renderReviewGateBody(card, canInteract, pushWrapped, pushButtonRow, pushDivider);
        break;
      case 'diff':
        this.renderDiffBody(card, pushWrapped, pushButtonRow, pushDivider);
        break;
      case 'visual':
        this.renderVisualBody(card, pushWrapped, pushButtonRow, pushDivider);
        break;
      case 'media':
        this.renderMediaBody(card, pushWrapped, pushButtonRow, pushDivider);
        break;
      case 'navigate':
        this.renderNavigateBody(card, pushWrapped, pushButtonRow, pushDivider);
        break;
    }

    // Optional envelope links on non-navigate cards.
    if (card.kind !== 'navigate' && card.links && card.links.length > 0) {
      this.renderEnvelopeLinks(card.links, pushWrapped);
    }

    out.push(`${indent}${border(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`)}`);
    return out;
  }

  private renderChoiceBody(
    card: InteractiveChoiceCard,
    canInteract: boolean,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    const flattened = flattenChoiceOptions(card);
    const instant = isInstantChoiceCard(card);
    const selected = this.props.selectedOptions ?? new Map<string, readonly string[]>();

    let optCursor = 0;
    for (const q of card.questions) {
      const multiTag = q.multiSelect ? ansi.dim(' (multi-select)') : '';
      pushWrapped(`${ansi.cyan('?')} ${sanitizeTerminalText(q.prompt)}${multiTag}`);
      const picked = selected.get(q.id) ?? [];
      for (const opt of q.options) {
        const flat = flattened[optCursor++]!;
        const isPicked = picked.includes(opt.label);
        const keyTag = ansi.boldCyan(`[${flat.index}]`);
        const mark = !instant ? (isPicked ? `${ansi.green('[✓]')} ` : `${ansi.dim('[ ]')} `) : '';
        const recTag = opt.recommended ? ` ${ansi.green('★')}` : '';
        const badgeTag = opt.badge ? ` ${ansi.yellow(`[${sanitizeTerminalText(opt.badge)}]`)}` : '';
        const descTag = opt.description
          ? ansi.dim(` — ${sanitizeTerminalText(opt.description)}`)
          : '';
        const labelText = isPicked
          ? ansi.boldGreen(sanitizeTerminalText(opt.label))
          : sanitizeTerminalText(opt.label);
        pushWrapped(
          `  ${keyTag} ${mark}${labelText}${recTag}${badgeTag}${descTag}`,
          canInteract ? { type: 'choice-option', optionIndex: flat.index } : undefined,
        );
      }
    }

    if (canInteract) {
      pushDivider();
      if (instant) {
        const maxNum = Math.min(9, flattened.length);
        pushWrapped(
          ansi.dim(`Keys: [1${maxNum > 1 ? `–${maxNum}` : ''}] select · click option · /card <n>`),
        );
      } else {
        const ready = canSubmitChoiceCard(card, selected);
        const submitLabel = sanitizeTerminalText(card.submitLabel ?? 'Submit selection');
        pushButtonRow([
          {
            text: ready
              ? ansi.boldGreen(`[y] ${submitLabel}`)
              : ansi.dim(`[y] ${submitLabel} (select options first)`),
            action: ready ? { type: 'choice-submit' } : undefined,
          },
          { text: ansi.dim('Keys: [1–N] toggle · /card <n>') },
        ]);
      }
    }
  }

  private renderConfirmBody(
    card: InteractiveConfirmCard,
    canInteract: boolean,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    if (card.steps && card.steps.length > 0) {
      for (let i = 0; i < card.steps.length; i += 1) {
        pushWrapped(`  ${ansi.cyan(`${i + 1}.`)} ${sanitizeTerminalText(card.steps[i]!)}`);
      }
    }
    if (canInteract) {
      const { confirmText, cancelText } = resolveConfirmCardLabels(card);
      const confirmStyle = card.severity === 'destructive' ? ansi.boldRed : ansi.boldGreen;
      pushDivider();
      pushButtonRow([
        {
          text: confirmStyle(`[y] ${sanitizeTerminalText(confirmText)}`),
          action: { type: 'confirm', decision: 'confirm' },
        },
        {
          text: ansi.red(`[n] ${sanitizeTerminalText(cancelText)}`),
          action: { type: 'confirm', decision: 'cancel' },
        },
      ]);
    }
  }

  private renderDispatchBody(
    card: InteractiveDispatchCard,
    canInteract: boolean,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    const fields: Array<[string, string | undefined]> = [
      ['Project', card.project],
      ['Task', card.task],
      ['Flow', card.flow],
      ['Slot', card.slot],
      ['Machine', card.machine],
      [
        'Runner',
        card.runner
          ? [card.runner, card.model, card.effort].filter(Boolean).join(' / ')
          : card.model,
      ],
    ];
    for (const [label, value] of fields) {
      if (!value) continue;
      pushWrapped(`  ${ansi.dim(`${label}:`)} ${sanitizeTerminalText(value)}`);
    }
    if (canInteract) {
      const label = sanitizeTerminalText(card.submitLabel ?? 'Dispatch');
      pushDivider();
      pushButtonRow([
        {
          text: ansi.boldGreen(`[y] ${label}`),
          action: { type: 'dispatch', decision: 'dispatch' },
        },
        {
          text: ansi.dim('[n] Dismiss'),
          action: { type: 'dispatch', decision: 'dismiss' },
        },
        { text: ansi.dim('Tab/Ctrl+K: keys · /card') },
      ]);
    }
  }

  private renderReviewGateBody(
    card: InteractiveReviewGateCard,
    canInteract: boolean,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    const meta = [
      ansi.dim(`run:${sanitizeTerminalText(card.runId)}`),
      ...(card.ticket ? [ansi.cyan(sanitizeTerminalText(card.ticket))] : []),
      ...(card.statusBadge ? [ansi.yellow(`[${sanitizeTerminalText(card.statusBadge)}]`)] : []),
      ...(card.costLabel ? [ansi.dim(sanitizeTerminalText(card.costLabel))] : []),
    ];
    pushWrapped(meta.join('  '));

    if (card.claims && card.claims.length > 0) {
      for (const claim of card.claims) {
        pushWrapped(`  ${styleClaimVerdict(claim.verdict)}  ${sanitizeTerminalText(claim.label)}`);
      }
    }

    if (card.media && card.media.length > 0) {
      pushWrapped(
        ansi.dim(
          `  Evidence media: ${card.media.length} item${card.media.length === 1 ? '' : 's'}`,
        ),
      );
    }

    if (card.openTarget) {
      const url = resolveCardTargetUrl(this.props.gatewayUrl, card.openTarget);
      const route = resolveCommandCenterCardTarget(card.openTarget);
      pushWrapped(`  ${ansi.dim('View:')} ${styledOsc8Link(route, url)}`);
    }

    if (canInteract && card.actions.length > 0) {
      pushDivider();
      const { approveAction, rejectAction } = resolveReviewGateShortcutActions(card);
      const buttons = card.actions.map((action, idx) => {
        const hotkey =
          action.id === approveAction?.id
            ? `[${idx + 1}/y]`
            : action.id === rejectAction?.id
              ? `[${idx + 1}/n]`
              : `[${idx + 1}]`;
        const style =
          action.tone === 'primary'
            ? ansi.boldGreen
            : action.tone === 'danger'
              ? ansi.boldRed
              : ansi.cyan;
        return {
          text: style(`${hotkey} ${sanitizeTerminalText(action.label)}`),
          action: {
            type: 'review-gate' as const,
            actionId: action.id,
            actionLabel: action.label,
          },
        };
      });
      pushButtonRow(buttons);
    }
  }

  private renderDiffBody(
    card: InteractiveDiffCard,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    const fileWord = card.summary.filesChanged === 1 ? 'file' : 'files';
    pushWrapped(
      `${ansi.dim(`${card.summary.filesChanged} ${fileWord}`)}  ${ansi.green(`+${card.summary.additions}`)}  ${ansi.red(`-${card.summary.deletions}`)}`,
    );

    const hasSnippets = card.files.some((f) => Boolean(f.snippet));
    const expanded = Boolean(this.props.diffExpanded);

    for (const file of card.files) {
      const statusChar =
        file.status === 'added'
          ? ansi.green('A')
          : file.status === 'deleted'
            ? ansi.red('D')
            : file.status === 'renamed'
              ? ansi.cyan('R')
              : ansi.yellow('M');
      const counts = `${ansi.green(`+${file.additions}`)} ${ansi.red(`-${file.deletions}`)}`;
      pushWrapped(
        `  ${statusChar} ${sanitizeTerminalText(file.path)}  ${counts}`,
        file.snippet ? { type: 'diff-toggle' } : undefined,
      );
      if (expanded && file.snippet) {
        for (const snippetLine of file.snippet.split('\n')) {
          pushWrapped(`    ${styleDiffSnippetLine(snippetLine)}`);
        }
      }
    }

    if (card.openTarget) {
      const url = resolveCardTargetUrl(this.props.gatewayUrl, card.openTarget);
      const route = resolveCommandCenterCardTarget(card.openTarget);
      pushWrapped(`  ${ansi.dim('Diff:')} ${styledOsc8Link(route, url)}`);
    }

    if (hasSnippets) {
      pushDivider();
      pushButtonRow([
        {
          text: ansi.cyan(expanded ? '[d] Hide diff hunks' : '[d] Show diff hunks'),
          action: { type: 'diff-toggle' },
        },
        { text: ansi.dim('/diff') },
      ]);
    }
  }

  private renderVisualBody(
    card: InteractiveVisualCard,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    if (card.summary) {
      pushWrapped(sanitizeTerminalText(card.summary));
    }
    const height = card.height ?? VISUAL_CARD_DEFAULT_HEIGHT;
    const bytes = Buffer.byteLength(card.html, 'utf8');
    const sizeLabel = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
    const formatTag = /<svg\b/i.test(card.html) ? 'HTML/SVG' : 'HTML';
    const metaParts = [
      ansi.dim(`${formatTag}`),
      ansi.dim(`height: ${height}px`),
      ansi.dim(sizeLabel),
      ...(card.annotatable ? [ansi.dim('annotatable')] : []),
    ];
    pushWrapped(`  ${metaParts.join(' · ')}`);

    if (this.props.visualExport) {
      const link = styledOsc8Link(this.props.visualExport.fileUrl, this.props.visualExport.fileUrl);
      pushWrapped(`  ${ansi.dim('File:')} ${link}`);
    }

    pushDivider();
    pushButtonRow([
      {
        text: ansi.boldMagenta('[o] Open in browser'),
        action: { type: 'visual-open' },
      },
      { text: ansi.dim('/open') },
    ]);
  }

  private renderMediaBody(
    card: InteractiveMediaCard,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    const scope = resolveMediaCardScope(card);

    for (let idx = 0; idx < card.items.length; idx += 1) {
      const item = card.items[idx]!;
      const icon = item.kind === 'video' ? ansi.magenta('[VID]') : ansi.cyan('[IMG]');
      const url = resolveMediaItemUrl(this.props.gatewayUrl, item, scope);
      const linkedPath = styledOsc8Link(item.artifactPath, url);
      const caption = item.caption ? ansi.dim(` — ${sanitizeTerminalText(item.caption)}`) : '';
      pushWrapped(
        `  ${ansi.boldCyan(`[${idx + 1}]`)} ${icon} ${sanitizeTerminalText(item.label)}${caption}`,
        { type: 'media-open', url, label: item.label, itemIndex: idx },
      );
      pushWrapped(`      ${ansi.dim(`${sanitizeTerminalText(item.runId)}/`)}${linkedPath}`, {
        type: 'media-open',
        url,
        label: item.label,
        itemIndex: idx,
      });
    }

    const primaryUrl = card.openTarget
      ? resolveCardTargetUrl(this.props.gatewayUrl, card.openTarget)
      : card.items[0]
        ? resolveMediaItemUrl(this.props.gatewayUrl, card.items[0], scope)
        : undefined;
    if (primaryUrl) {
      pushDivider();
      pushButtonRow([
        {
          text: ansi.boldCyan('[o] Open media'),
          action: { type: 'media-open', url: primaryUrl, label: card.title },
        },
        { text: ansi.dim('/open') },
      ]);
    }
  }

  private renderNavigateBody(
    card: InteractiveNavigateCard,
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
    pushButtonRow: (
      buttons: ReadonlyArray<{ text: string; action?: ChatCardUiAction }>,
      sep?: string,
    ) => void,
    pushDivider: () => void,
  ): void {
    for (let idx = 0; idx < card.links.length; idx += 1) {
      const link = card.links[idx]!;
      const route = resolveCommandCenterCardTarget(link.target);
      const url = resolveCardTargetUrl(this.props.gatewayUrl, link.target);
      const desc = link.description ? ansi.dim(` — ${sanitizeTerminalText(link.description)}`) : '';
      pushWrapped(
        `  ${ansi.boldCyan(`[${idx + 1}]`)} ${styledOsc8Link(link.label, url)} ${ansi.dim(`(${route})`)}${desc}`,
        { type: 'navigate-open', url, label: link.label, linkIndex: idx },
      );
    }

    const first = card.links[0];
    if (first) {
      const url = resolveCardTargetUrl(this.props.gatewayUrl, first.target);
      pushDivider();
      pushButtonRow([
        {
          text: ansi.boldCyan(`[o] Open ${sanitizeTerminalText(first.label)}`),
          action: { type: 'navigate-open', url, label: first.label, linkIndex: 0 },
        },
        { text: ansi.dim('/open') },
      ]);
    }
  }

  private renderEnvelopeLinks(
    links: readonly InteractiveCardLink[],
    pushWrapped: (line: string, action?: ChatCardUiAction) => void,
  ): void {
    for (let idx = 0; idx < links.length; idx += 1) {
      const link = links[idx]!;
      const route = resolveCommandCenterCardTarget(link.target);
      const url = resolveCardTargetUrl(this.props.gatewayUrl, link.target);
      pushWrapped(`  ↗ ${styledOsc8Link(link.label, url)} ${ansi.dim(`(${route})`)}`, {
        type: 'navigate-open',
        url,
        label: link.label,
        linkIndex: idx,
      });
    }
  }
}
