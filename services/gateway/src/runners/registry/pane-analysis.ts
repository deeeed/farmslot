import { normalizeRunner } from '@farmslot/protocol';

import { instructionNeedle, normalizeInstructionText } from '../observability-prompt-digest.js';
import {
  runnerPaneContainsInstruction,
  runnerPaneHasQueuedInstruction,
  runnerPaneWithoutPromptSuggestion,
} from '../runner-pane-input.js';

import { runnerPaneHasDeferredLaunchBlocker } from './launch-blockers.js';
import type { ComposerDraftState } from './types.js';

function grokLineLooksWaiting(value: string): boolean {
  if (/continue|resume|waiting|press enter|send a message|type a message/i.test(value)) {
    return true;
  }
  // Empty composer only. Grok echoes submitted task text after ❯ while still working.
  const composerCore = value.replace(/[│┃]/g, '').trim();
  if (composerCore === '❯' || /^❯\s*$/.test(composerCore)) return true;
  if (/^❯\s+\S/.test(composerCore)) return false;
  return /(^|\s)❯\s*$/.test(composerCore);
}

export function runnerLineLooksWaiting(line: string, runnerId?: string | null): boolean {
  const runner = normalizeRunner(runnerId);
  const value = line.trim();
  if (!value) return false;
  if (runner === 'claude') {
    return (
      value === '❯' ||
      value.startsWith('⏵⏵') ||
      value.endsWith('❯') ||
      (value.includes('Allow') && value.includes('?')) ||
      /^\d+\.\s/.test(value) ||
      /press enter to continue/i.test(value) ||
      /waiting for input/i.test(value)
    );
  }
  if (runner === 'codex' || runner === 'opencode') {
    return (
      value === '›' || value.startsWith('› ') || /continue|resume|waiting|press enter/i.test(value)
    );
  }
  if (runner === 'cursor') {
    return /continue|resume|waiting|press enter|send a message|type a message|plan, search, build anything/i.test(
      value,
    );
  }
  if (runner === 'grok') return grokLineLooksWaiting(value);
  return false;
}

export function runnerPaneLooksIdle(lines: string[], runnerId?: string | null): boolean {
  const fullPane = lines.join('\n');
  // Launch blockers (MCP init, session warmup, etc.) can live outside the composer tail.
  if (runnerPaneHasDeferredLaunchBlocker(fullPane, runnerId)) return false;
  const tail = lines
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8);
  return tail.some((line) => runnerLineLooksWaiting(line, runnerId));
}

export function paneShowsBusyComposer(pane: string): boolean {
  return (
    /tab to queue message/i.test(pane) ||
    /Working \(/i.test(pane) ||
    /background terminal running/i.test(pane) ||
    /[·*•✶]\s*Composing[…\.]/i.test(pane)
  );
}

function readPiComposer(pane: string): string | null {
  // Pi draws an unlabeled editor above its directory and context footer.
  const rawLines = pane.trimEnd().split('\n');
  const lines = runnerPaneWithoutPromptSuggestion(pane).trimEnd().split('\n');
  const footer = lines.map((line) => /^\s*~?\//.test(line)).lastIndexOf(true);
  if (footer < 3 || !/(?:^|\s)(?:\d+(?:\.\d+)?%|\?)\/\d/.test(lines[footer + 1] ?? '')) return null;
  const bottom = lines[footer - 1]?.trimEnd();
  if (!bottom || !/^─{8,}$/.test(bottom)) return null;
  const candidates = lines
    .slice(0, footer - 1)
    .flatMap((line, index) => (line.trimEnd() === bottom ? [index] : []));
  const top = candidates.at(-1);
  if (top === undefined || top >= footer - 2) return null;
  const input = lines.slice(top + 1, footer - 1);
  if (candidates.length > 1 && !input.some((line) => line.trim().length > 0)) {
    const caret = rawLines[top + 1] ?? '';
    if (input.length !== 1 || !/^\s*\x1b\[(?:0;)?7m \x1b\[0m\s*$/.test(caret)) return null;
  }
  return input.join('\n').trim();
}

export function runnerPaneComposerDraftState(
  pane: string,
  runnerId?: string | null,
): ComposerDraftState {
  const composerPane = runnerPaneWithoutPromptSuggestion(pane);
  if (paneShowsBusyComposer(composerPane)) return 'draft';
  if (normalizeRunner(runnerId) === 'pi') {
    const input = readPiComposer(pane);
    return input === null ? 'unknown' : input ? 'draft' : 'empty';
  }
  const markers = normalizeRunner(runnerId) === 'codex' ? ['›', '❯'] : ['❯', '›'];
  const lines = composerPane
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trimStart();
    const marker = markers.find((m) => line.startsWith(m));
    if (!marker) continue;
    const rest = line.slice(marker.length).trim();
    const withoutStatus = rest.replace(/\s*ctx:\d+%\s*$/i, '').trim();
    return withoutStatus ? 'draft' : 'empty';
  }
  return 'unknown';
}

export function runnerPaneHasProgressAfterInstruction(pane: string, message: string): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  const compactPane = normalizeInstructionText(pane);
  const idx = compactPane.lastIndexOf(needle);
  if (idx === -1) return false;
  const after = compactPane.slice(idx + needle.length);
  return (
    /\b(Working|Running|Reading|Explored|Edited|Editing|Ran|Starting session|Thinking|Thought|Turn completed|UserPromptSubmit hook|SessionStart hook|Effecting|Pollinating)\b/i.test(
      after,
    ) || /[•✔✖]\s/.test(after)
  );
}

function claudePaneShowsSubmittedInstruction(pane: string, message: string): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  const compactPane = normalizeInstructionText(pane);
  const idx = compactPane.lastIndexOf(needle);
  if (idx === -1) return false;
  const after = compactPane.slice(idx + needle.length);
  return /(?:^|\s)❯(?:\s|$)/.test(after) || /\bctx:\d+%\b/i.test(after);
}

function grokComposerTail(pane: string): string {
  const lines = pane.split('\n');
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#\d+\s/.test(lines[i] ?? '')) {
      start = i + 1;
    }
  }
  return lines.slice(start).join('\n');
}

function grokPaneShowsSubmittedInstruction(pane: string, message: string): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  if (runnerPaneHasDeferredLaunchBlocker(pane, 'grok')) return false;
  const compactPane = normalizeInstructionText(pane);
  if (
    !new RegExp(`#\\d+\\s+${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(compactPane)
  ) {
    return false;
  }
  if (runnerPaneHasProgressAfterInstruction(pane, message)) return true;
  return !runnerPaneHasPendingInstruction(grokComposerTail(pane), message, 'grok');
}

export function runnerPaneShowsSubmittedInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  switch (normalizeRunner(runnerId)) {
    case 'claude':
      return claudePaneShowsSubmittedInstruction(pane, message);
    case 'grok':
      return grokPaneShowsSubmittedInstruction(pane, message);
    default:
      return false;
  }
}

/**
 * A busy Codex turn keeps its progress on screen while the prompt sits unsent in
 * the live composer, so progress with the prompt visible proves nothing there.
 */
export function runnerPaneHoldsUnsentCodexPrompt(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  return (
    normalizeRunner(runnerId) === 'codex' &&
    !runnerPaneHasQueuedInstruction(pane, message) &&
    runnerPaneHasBufferedInstruction(pane, message, runnerId)
  );
}

/** Pre-send duplicate guard — stricter than post-send acceptance for Grok MCP races. */
export function runnerPaneShowsPreSendDuplicateInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  if (runnerPaneHoldsUnsentCodexPrompt(pane, message, runnerId)) return false;
  const runner = normalizeRunner(runnerId);
  return (
    runnerPaneShowsCurrentInteractiveProgress(pane, runner) &&
    runnerPaneContainsInstruction(pane, message)
  );
}

function paneLineLooksShellPrompt(line: string): boolean {
  return /^[^\s@]+@[^\s]+\s+\S+\s+[%$#]\s*$/.test(line.trim());
}

function lineShowsRunnerProgress(line: string, runner: string): boolean {
  if (runner === 'claude' || runner === 'codex') {
    // Codex renders bullet-prefixed progress (`• Working (2m 02s • esc to interrupt)`,
    // `• Explored`, `• Ran …`) with an animated timer rather than the braille spinner,
    // so it shares claude's matcher.
    return (
      /(?:[✻✢✽✶✷✸✹✺✼✣*•]\s*)?(Spinning|Running|Working|Reading|Thinking|Composing|Editing|Explored|Effecting|Pollinating)[…\.]?/i.test(
        line,
      ) ||
      (runner === 'claude' && /(?:[✻✢✽✶✷✸✹✺✼✣*•]\s*)?Churning[…\.]?/i.test(line)) ||
      /running in the background|esc to interrupt/i.test(line) ||
      /\b(Thinking|Thought)\b/i.test(line)
    );
  }
  return (
    /[⠁-⣿⠀]+\s*(Reading|Composing|Working|Editing|Running|Starting session)\b(?:\s+\d+\s+tokens)?/i.test(
      line,
    ) || /\b(Thinking|Thought)\b/i.test(line)
  );
}

export function runnerPaneShowsCurrentInteractiveProgress(
  pane: string,
  runnerId?: string | null,
): boolean {
  const runner = normalizeRunner(runnerId);
  if (runner !== 'cursor' && runner !== 'grok' && runner !== 'claude' && runner !== 'codex')
    return false;
  const tail = pane
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-12);
  let progressIndex = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (lineShowsRunnerProgress(tail[i] ?? '', runner)) {
      progressIndex = i;
      break;
    }
  }
  if (progressIndex === -1) return false;
  const afterProgress = tail.slice(progressIndex + 1);
  if (afterProgress.some((line) => paneLineLooksShellPrompt(line))) return false;
  const laterTuiPrompt =
    (runner === 'claude' || runner === 'codex') &&
    afterProgress.some((line) => runnerLineLooksWaiting(line, runner));
  if (laterTuiPrompt) {
    const progressLine = tail[progressIndex] ?? '';
    const hasLiveActivityMarker =
      /…|\.\.\.|esc to interrupt|running in the background|\(\s*\d+[smh]\b/i.test(progressLine);
    if (!hasLiveActivityMarker) return false;
  }
  return true;
}

function paneTailText(pane: string, lines = 12): string {
  return pane.split('\n').slice(-lines).join('\n');
}

export function runnerPaneShowsTaskAlreadyRunning(
  pane: string,
  message: string,
  marker: string,
  runnerId?: string | null,
): boolean {
  if (!runnerPaneShowsCurrentInteractiveProgress(pane, runnerId)) return false;
  if (runnerPaneHoldsUnsentCodexPrompt(pane, message, runnerId)) return false;
  const tail = paneTailText(pane, 80);
  return runnerPaneContainsInstruction(tail, message) || Boolean(marker && tail.includes(marker));
}

export function runnerPaneShowsPromptAccepted(
  pane: string,
  previousPane: string,
  message: string,
  marker: string,
  runnerId?: string | null,
): boolean {
  if (pane === previousPane) return false;
  if (
    !runnerPaneHoldsUnsentCodexPrompt(pane, message, runnerId) &&
    runnerPaneShowsCurrentInteractiveProgress(pane, runnerId) &&
    (runnerPaneContainsInstruction(pane, message) ||
      (marker && paneTailText(pane, 16).includes(marker)))
  ) {
    return true;
  }
  if (runnerPaneHasQueuedInstruction(pane, message)) return true;
  if (runnerPaneHasBufferedInstruction(pane, message, runnerId)) return false;
  if (runnerPaneShowsSubmittedInstruction(pane, message, runnerId)) return true;
  if (runnerPaneHasProgressAfterInstruction(pane, message)) return true;
  if (marker && pane.includes(marker)) return !runnerPaneLooksIdle(pane.split('\n'), runnerId);
  return !runnerPaneLooksIdle(pane.split('\n'), runnerId);
}

export function runnerPaneHasPendingInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  const needle = instructionNeedle(message);
  if (!needle) return false;
  const lines = pane
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = lines.slice(-12).join(' ');
  const compactTail = normalizeInstructionText(tail);
  if (compactTail.lastIndexOf(needle) === -1) return false;
  if (runnerPaneHasProgressAfterInstruction(tail, message)) return false;

  const runner = normalizeRunner(runnerId);
  if (runner === 'codex') {
    return /(^|\s)›\s/.test(compactTail) && /\bContext\s+\d+%|\bgpt-[\w.-]+\b/i.test(compactTail);
  }
  if (runner === 'cursor') {
    return (
      /plan, search, build anything|composer\s+\d/i.test(compactTail) &&
      compactTail.includes(needle)
    );
  }
  if (runner === 'grok') {
    return compactTail.includes(needle) && /(^|\s|[│┃])❯(?:\s|[│┃]|$)/.test(compactTail);
  }
  if (runner === 'claude') {
    if (claudePaneShowsSubmittedInstruction(pane, message)) return false;
    return (
      compactTail.includes(needle) && (compactTail.includes('❯') || /ctx:\d+%/i.test(compactTail))
    );
  }
  return false;
}

export function runnerPaneHasBufferedInstruction(
  pane: string,
  message: string,
  runnerId?: string | null,
): boolean {
  if (normalizeRunner(runnerId) === 'pi') {
    const input = readPiComposer(pane);
    return !!input && normalizeInstructionText(input) === normalizeInstructionText(message);
  }
  if (runnerPaneShowsSubmittedInstruction(pane, message, runnerId)) return false;
  if (runnerPaneHasPendingInstruction(pane, message, runnerId)) return true;
  if (normalizeRunner(runnerId) === 'claude') return false;
  return (
    runnerPaneContainsInstruction(pane, message) &&
    !runnerPaneHasProgressAfterInstruction(pane, message)
  );
}

export function runnerPaneShouldSubmitExistingInstruction(
  pane: string,
  message: string,
  marker: string,
  runnerId?: string | null,
  options: { allowMarkerOnly?: boolean } = {},
): boolean {
  if (runnerPaneHasBufferedInstruction(pane, message, runnerId)) return true;
  if (
    options.allowMarkerOnly !== true ||
    !marker ||
    !paneTailText(pane).includes(marker) ||
    runnerPaneHasProgressAfterInstruction(pane, message)
  ) {
    return false;
  }
  return true;
}
