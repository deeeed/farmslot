import { DEFAULT_STANDALONE_APPROVAL_MODE, type NativeSessionInfo } from '@farmslot/protocol';
import { catalogForNativeRunners, nativeLaunchContextKey } from '@farmslot/review-dispatch';

import { APPLE_PLATFORM } from '../../../utils/keyboard-chord.js';
import { isShown, shortcutFocus } from '../../../utils/keyboard-focus.js';
import { liveShortcutBindings } from '../../../utils/keyboard-shortcuts-live.js';
import { matchesShortcut } from '../../../utils/keyboard-shortcuts-registry.js';
import { isAbsolutePath } from '../../../utils/t3/path.js';
import { buildHash, hashParams, navigateHash, parseHashRoute } from '../../../utils/url-state.js';
import type { ChatOpenFileDetail } from '../chat-open-events.js';
import {
  isComposerFocusShortcutKey,
  isEditableShortcutTarget,
  isSplitDrawerShortcutKey,
  isWorkspaceBesideChord,
} from '../native-session-steer-model.js';

import { composerField } from './native-session-view-composer-field.js';
import { getCachedArtifacts, resolveLaunchChoices } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import { sessionFiles } from './native-workspace-files.js';
import { openInSessionWorkspace, setWorkspaceOpen } from './native-workspace-open.js';
import { workspaceLinkPath } from './workspace-link-path.js';

/** A launch target the view filled in itself. Choosing one, even the same, ends that. */
export interface FilledLaunch {
  /** The target as filled in; once the view shows another, somebody typed it. */
  key: string;
  /** Machine the address asked for. Filling in rewrites the address, so it is kept from before. */
  requested: string;
  /** Current inventory and machine names confirmed it. */
  settled: boolean;
}
export const filledLaunches = new WeakMap<NativeSessionViewState, FilledLaunch>();

export function chooseLaunch(host: NativeSessionViewState, value: string): void {
  const previousNode = host.executionNodeId;
  const choice = resolveLaunchChoices(host).find((entry) => entry.key === value);
  if (!choice || choice.unavailableReason) return;
  filledLaunches.delete(host);
  host.customCwd = choice.kind === 'custom';
  host.executionNodeId = choice.executionNodeId;
  host.cwd = choice.cwd;
  if (!choice.slotId) host.launchMode = 'chat';
  host.error = '';
  if (previousNode !== host.executionNodeId) {
    host.profile = undefined;
    host.profileReady = true;
    host.profileNodeId = host.executionNodeId;
  }
  host.syncLaunchUrl();
}

export function chooseCustomLaunch(
  host: NativeSessionViewState,
  executionNodeId: string,
  cwd: string,
): void {
  const previousNode = host.executionNodeId;
  const choice = resolveLaunchChoices(host).find(
    (entry) => entry.kind === 'custom' && entry.executionNodeId === executionNodeId,
  );
  if (!choice || choice.unavailableReason) return;
  filledLaunches.delete(host);
  host.customCwd = true;
  host.executionNodeId = choice.executionNodeId;
  host.cwd = cwd.trim() || choice.cwd;
  host.launchMode = 'chat';
  host.error = '';
  if (previousNode !== host.executionNodeId) {
    host.profile = undefined;
    host.profileReady = true;
    host.profileNodeId = host.executionNodeId;
  }
  host.syncLaunchUrl();
}

export function syncLaunchUrl(host: NativeSessionViewState): void {
  if (
    host.worker ||
    host.compact ||
    host.selectedId ||
    host.fixture ||
    parseHashRoute().route !== host.navigationRoute
  ) {
    return;
  }
  const params = hashParams();
  params.set('cwd', host.cwd);
  params.set('executionNodeId', host.executionNodeId);
  params.set('custom', String(host.customCwd));
  params.set('runner', host.runner);
  params.set('model', host.model);
  params.set('mode', host.mode);
  if (host.approvalMode === DEFAULT_STANDALONE_APPROVAL_MODE) params.delete('approvalMode');
  else params.set('approvalMode', host.approvalMode);
  const effort = host.executionPicker.toSelection().effort;
  if (effort) params.set('effort', effort);
  else params.delete('effort');
  navigateHash(buildHash(host.navigationRoute, params), 'replace');
}

export function startNewSessionHere(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
): void {
  const targetNode = session.executionNodeId || 'local';
  const targetCwd = session.cwd;
  const targetRunner = session.runner;
  const targetModel = session.observedModel ?? session.model ?? '';
  const targetMode = session.mode;

  host.contextPopoverOpen = false;
  host.subagentsPopoverOpen = false;
  host.subagentView = undefined;
  host.sessionName = '';
  host.selectRouted('');

  const choices = resolveLaunchChoices(host);
  const exactKey = nativeLaunchContextKey({ cwd: targetCwd, executionNodeId: targetNode });
  const exactMatch = choices.find(
    (choice) => choice.kind === 'workspace' && choice.key === exactKey && !choice.unavailableReason,
  );
  if (exactMatch) {
    chooseLaunch(host, exactMatch.key);
  } else {
    const customChoice = choices.find(
      (choice) =>
        choice.kind === 'custom' &&
        choice.executionNodeId === targetNode &&
        !choice.unavailableReason,
    );
    if (customChoice) {
      chooseCustomLaunch(host, targetNode, targetCwd);
    } else {
      filledLaunches.delete(host);
      host.executionNodeId = targetNode;
      host.cwd = targetCwd;
      host.customCwd = true;
    }
  }

  if (host.catalog) {
    host.executionPicker.setCatalog(
      catalogForNativeRunners(host.catalog.runners, undefined, host.executionNodeId),
    );
  }
  if (targetRunner) host.runner = targetRunner;
  if (targetModel) {
    host.model = targetModel;
    host.preservedLaunchModel = {
      executionNodeId: host.executionNodeId,
      runner: host.runner,
      model: targetModel,
    };
  } else {
    host.preservedLaunchModel = undefined;
  }
  host.mode = targetMode;
  // Per ADR-057, a new standalone launch starts from the default; Ask requires a fresh choice.
  host.approvalMode = DEFAULT_STANDALONE_APPROVAL_MODE;
  host.syncLaunchUrl();
}

export async function toggleFullscreen(host: NativeSessionViewState): Promise<void> {
  try {
    if (host.matches(':fullscreen')) await document.exitFullscreen();
    else await host.requestFullscreen();
  } catch (error) {
    host.error = error instanceof Error ? error.message : String(error);
  }
}

/** Where a path in a message points outside the checkout, for the session's machine to read. */
export function resolveExternalClickPath(rawPath: string, cwd: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (isAbsolutePath(trimmed) || trimmed.startsWith('~/')) return trimmed;
  if (trimmed.split('/').includes('..') && isAbsolutePath(cwd)) {
    const stack = cwd.replace(/\\/g, '/').split('/').filter(Boolean);
    for (const part of trimmed.replace(/\\/g, '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') stack.pop();
      else stack.push(part);
    }
    return stack.length > 0 ? `/${stack.join('/')}` : null;
  }
  return null;
}

export function handleOpenFile(
  host: NativeSessionViewState,
  event: CustomEvent<ChatOpenFileDetail>,
): void {
  const cwd = host.session?.cwd;
  // The view around this chat opens it, and has taken the event when it can.
  if (!cwd || !host.workspaceAllowed || host.externalWorkspace) return;
  const { path, line } = event.detail;
  const relative = workspaceLinkPath(path, cwd);
  if (!relative) {
    const externalTarget = resolveExternalClickPath(path, cwd);
    if (!externalTarget) {
      host.error = `${path} is outside this conversation's workspace (${cwd}).`;
      return;
    }
    host.error = '';
    setWorkspaceOpen(host, true);
    void host.updateComplete.then(() =>
      host.renderRoot
        .querySelector('native-workspace')
        ?.openExternalPath(externalTarget, line ?? 0),
    );
    return;
  }
  openInSessionWorkspace(host, relative, line ?? 0, event.detail.otherPane);
}

/** Whether a window shortcut belongs to this visible, full chat view. */
export function isActiveShortcutTarget(
  host: NativeSessionViewState,
  event: KeyboardEvent,
): boolean {
  if (!host.isConnected || host.hidden || (host.compact && !host.worker)) return false;
  const composedTarget =
    typeof event.composedPath === 'function' ? event.composedPath()[0] : event.target;
  if (typeof Node !== 'undefined' && composedTarget instanceof Node) {
    if (host.contains(composedTarget) || host.renderRoot?.contains(composedTarget)) return true;
    if (
      typeof Element !== 'undefined' &&
      composedTarget instanceof Element &&
      composedTarget.closest('native-session-view:not([compact])')
    ) {
      return false;
    }
  }
  if (host.offsetParent !== null) return true;
  const rect = host.getBoundingClientRect?.();
  return Boolean(rect && (rect.width > 0 || rect.height > 0));
}

function activeShadowElement(): Element | null {
  if (typeof document === 'undefined') return null;
  let current: Element | null = document.activeElement;
  while (current?.shadowRoot?.activeElement) {
    current = current.shadowRoot.activeElement;
  }
  return current;
}

/** Focuses the message box with the caret after the draft. False when there is none to type in. */
export function focusComposer(host: NativeSessionViewState): boolean {
  const field = composerField(host, false);
  if (!field || field.disabled || !isShown(field)) return false;
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);
  field.scrollIntoView({ block: 'nearest' });
  return true;
}

export function handleWindowKeyDown(host: NativeSessionViewState, event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  if (isComposerFocusShortcutKey(event)) {
    if (isActiveShortcutTarget(host, event) && focusComposer(host)) event.preventDefault();
    return;
  }
  const bindings = liveShortcutBindings();
  if (matchesShortcut(event, 'find.file', bindings, shortcutFocus(event), APPLE_PLATFORM)) {
    // Slot View finds files for the worker chat it shows.
    if (host.closest('slot-view') || !isActiveShortcutTarget(host, event)) return;
    event.preventDefault();
    sessionFiles(host).showQuickOpen();
    return;
  }
  if (!isSplitDrawerShortcutKey(event, APPLE_PLATFORM, bindings)) return;
  // The Cmd+D alias stays out of text fields, even ones in another shadow root.
  if (
    !isWorkspaceBesideChord(event, APPLE_PLATFORM, bindings) &&
    isEditableShortcutTarget({ target: activeShadowElement() })
  ) {
    return;
  }
  if (!isActiveShortcutTarget(host, event)) return;
  const session = host.session;
  if (!session) return;
  if (host.workspaceAllowed) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (host.externalWorkspace) {
      host.dispatchEvent(new CustomEvent('chat-toggle-files', { bubbles: true, composed: true }));
      return;
    }
    setWorkspaceOpen(host, !host.workspace);
    return;
  }
  const sessionScope = `${session.executionNodeId}:${session.id}`;
  const artifacts = getCachedArtifacts(host, host.timeline(), sessionScope);
  if (artifacts.length > 0 || host.artifactsDrawerOpen) {
    event.preventDefault();
    event.stopImmediatePropagation();
    host.artifactsDrawerOpen = !host.artifactsDrawerOpen;
    if (host.artifactsDrawerOpen) host.contextPopoverOpen = false;
  }
}
