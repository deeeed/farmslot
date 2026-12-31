// Dictation into one text field, for voice-field.ts, which loads this with the first press.
import { html, type ReactiveController, type ReactiveControllerHost } from 'lit';

import { voiceContextForConversation } from '@farmslot/protocol/voice';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { colors, fonts, radii } from '../../../styles/theme-tokens.js';
import type { ChunkFailure } from '../../../utils/stale-chunk-reload.js';
import {
  mergeDictatedText,
  type RecordedVoice,
  VoiceDictationController,
  type VoiceDictationControls,
} from '../voice-dictation-controller.js';

import { VOICE_UNAVAILABLE } from './microphone-problem.js';
import { renderVoiceClips } from './voice-clip-bubble.js';
import type { VoiceClipStore } from './voice-clip-store.js';
import { fieldVoiceClips } from './voice-clips.js';
import { renderVoiceDictationBar } from './voice-dictation-view.js';
import {
  availableVoiceEngines,
  readVoiceEngineChoice,
  selectVoiceEngine,
  type VoiceEngine,
} from './voice-engine.js';
import { voiceStyles } from './voice-styles.js';

/** What dictation uses of an input or a textarea. */
export interface DictatedField {
  value: string;
  readonly maxLength: number;
  matches(selectors: string): boolean;
  getRootNode(): EventTarget;
  dispatchEvent(event: Event): boolean;
}

/** The element around the field. */
export interface DictationFieldHost extends ReactiveControllerHost {
  readonly field: DictatedField | null;
  readonly disabled: boolean;
}

/** Test seams; the page's own recorder, engines and recordings apply without them. */
export interface FieldDictationDeps {
  engines?: () => VoiceEngine[];
  clips?: VoiceClipStore;
  controller?: (host: ReactiveControllerHost) => VoiceDictationControls;
}

const STYLES = html`<style>
  ${voiceStyles.cssText} .voice-bar,
  .voice-clips {
    margin-top: 6px;
    font: 400 12px ${fonts.mono};
    letter-spacing: normal;
    text-align: left;
    text-transform: none;
    color: ${colors.textPrimary};
  }
  .voice-bar--error {
    color: #fca5a5;
  }
  .voice-bar button,
  .voice-clips button {
    min-height: 28px;
    padding: 4px 10px;
    border: 1px solid ${colors.textMuted};
    border-radius: ${radii.md};
    background: ${colors.bgCard};
    color: ${colors.textPrimary};
    font: inherit;
    cursor: pointer;
  }
  .voice-bar button:hover,
  .voice-clips button:hover {
    border-color: ${colors.accent};
    background: ${colors.bgCardHover};
  }
  .voice-bar button:focus-visible,
  .voice-clips button:focus-visible {
    outline: 2px solid ${colors.accentHover};
    outline-offset: 2px;
  }
  .voice-bar button.primary,
  .voice-clips button.primary {
    border-color: ${colors.accent};
    font-weight: 600;
  }
</style>`;

const gatewayEngines = () =>
  availableVoiceEngines(gateway.authenticatedConnection?.capabilities?.voiceStt);

/** Adds the text at the end of the field, cut at its limit as a paste is, and tells its owner. */
function insertDictatedText(field: DictatedField, text: string): void {
  const merged = mergeDictatedText(field.value, text);
  field.value = field.maxLength >= 0 ? merged.slice(0, field.maxLength) : merged;
  field.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      composed: true,
      inputType: 'insertText',
      data: text,
    }),
  );
}

let fields = 0;

/**
 * The field's draft lives only in the page, and so do its recordings: they go when the field does.
 * `VoiceDictationController` keeps the microphone to one field or chat at a time.
 */
export class FieldDictation implements ReactiveController {
  private readonly scope = `field:${(fields += 1)}`;
  private readonly clips: VoiceClipStore;
  private readonly engines: () => VoiceEngine[];
  private readonly controller: VoiceDictationControls;
  private stopClips?: () => void;
  private root?: EventTarget;

  constructor(
    private readonly host: DictationFieldHost,
    deps: FieldDictationDeps = {},
  ) {
    this.clips = deps.clips ?? fieldVoiceClips;
    this.engines = deps.engines ?? gatewayEngines;
    // Before the controller's own: when the field goes, its recording is dropped and not kept.
    host.addController(this);
    this.controller = deps.controller?.(host) ?? new VoiceDictationController(host);
  }

  hostConnected(): void {
    this.stopClips = this.clips.subscribe(() => {
      this.deliver();
      this.host.requestUpdate();
    });
    window.addEventListener('vite:preloadError', this.keepPage);
    // A toggle does not bubble, so it is caught on its way down.
    this.root = this.host.field?.getRootNode();
    this.root?.addEventListener('toggle', this.folded, true);
  }

  hostDisconnected(): void {
    this.drop();
    this.stopClips?.();
    window.removeEventListener('vite:preloadError', this.keepPage);
    this.root?.removeEventListener('toggle', this.folded, true);
  }

  /** The field may take text again. */
  hostUpdated(): void {
    this.deliver();
  }

  get recording(): boolean {
    return this.controller.phase === 'recording';
  }

  /** Between a press and the recording, or between its end and its transcription. */
  get busy(): boolean {
    return this.controller.active && !this.recording;
  }

  private own() {
    return this.clips.snapshot.filter(({ scope }) => scope === this.scope);
  }

  /** A reload for a newer build waits: these recordings are nowhere else. */
  private readonly keepPage = (failure: ChunkFailure): void => {
    if (this.controller.active || this.own().length) failure.held = true;
  };

  private inClosedDisclosure(): boolean {
    return this.host.field?.matches('details:not([open]) *') ?? false;
  }

  /** Nobody sees the recording or its Cancel in a closed disclosure, so it ends there. */
  private readonly folded = (): void => {
    if (this.inClosedDisclosure())
      this.controller.leave('Recording stopped when its field was closed. It is safe.');
  };

  press(): void {
    if (this.recording) return void this.controller.stop();
    // The first press waits for this file, and the disclosure may have closed meanwhile.
    if (this.inClosedDisclosure()) return;
    const engine = selectVoiceEngine(this.engines());
    if (engine) void this.controller.start(engine, 'draft', this.keep);
    else
      this.controller.explainEngine(
        'draft',
        readVoiceEngineChoice() === 'local' ? undefined : VOICE_UNAVAILABLE,
      );
  }

  /** Forgets everything spoken for this field so far. */
  drop(): void {
    this.controller.cancel();
    this.clips.discardScope(this.scope);
  }

  private readonly keep = (recording: RecordedVoice): void => {
    this.clips.add({
      ...recording,
      scope: this.scope,
      account: getResourceWorkspaceKey() ?? '',
      context: voiceContextForConversation(undefined, getState().fleet?.slots),
    });
  };

  private deliver(): void {
    const { field } = this.host;
    if (!field || this.host.disabled || field.matches(':disabled')) return;
    this.clips.deliver(this.scope, (text) => {
      insertDictatedText(field, text);
      return true;
    });
  }

  render() {
    return html`${STYLES}${renderVoiceDictationBar({
      controller: this.controller,
      target: 'draft',
    })}${renderVoiceClips(this.clips.snapshot, this.scope, this.clips)}`;
  }
}
