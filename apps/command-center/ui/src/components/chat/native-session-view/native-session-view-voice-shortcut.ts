// The voice record shortcut: it presses the microphone button of the chat it belongs to.
import { APPLE_PLATFORM } from '../../../utils/keyboard-chord.js';
import { isModalShown, shortcutFocus } from '../../../utils/keyboard-focus.js';
import { liveShortcutBindings } from '../../../utils/keyboard-shortcuts-live.js';
import { matchesShortcut } from '../../../utils/keyboard-shortcuts-registry.js';
import { activeDictation } from '../voice-dictation-controller.js';

import { isActiveShortcutTarget } from './native-session-view-launch-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/** The chat the keyboard is in, however small its tile; else the full chat on screen. */
function takesVoiceShortcut(host: NativeSessionViewState, event: KeyboardEvent): boolean {
  if (isModalShown()) return false;
  const typedIn = event.composedPath().find((node) => 'voiceDictation' in node);
  return typedIn ? typedIn === host : isActiveShortcutTarget(host, event);
}

/** True when the key press was the shortcut, whichever chat it belongs to. */
export function handleVoiceShortcut(host: NativeSessionViewState, event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  const bindings = liveShortcutBindings();
  if (!matchesShortcut(event, 'chat.voiceRecord', bindings, shortcutFocus(event), APPLE_PLATFORM))
    return false;
  const dictation = activeDictation();
  if (dictation) {
    // It ends from anywhere, also where a new one could not start: offline or behind a dialog.
    if (dictation !== host.voiceDictation) return true;
    event.preventDefault();
    if (!event.repeat) void dictation.stop();
    return true;
  }
  if (!takesVoiceShortcut(host, event)) return true;
  const button = host.renderRoot.querySelector<HTMLButtonElement>('.voice-btn');
  if (!button) return true;
  event.preventDefault();
  if (!event.repeat) button.click(); // A disabled button ignores it.
  return true;
}
