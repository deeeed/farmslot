import type { VoiceClip } from './voice-clip.js';

export interface VoiceClipPlayback {
  clipId: string | null;
  playing: boolean;
  positionMs: number;
  error: string;
}

const STOPPED: VoiceClipPlayback = { clipId: null, playing: false, positionMs: 0, error: '' };

/** Plays one recording at a time. */
class VoiceClipPlayer {
  private audio: HTMLAudioElement | null = null;
  private readonly listeners = new Set<() => void>();
  state: VoiceClipPlayback = STOPPED;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  toggle(clip: Pick<VoiceClip, 'id' | 'audio'>): void {
    if (this.audio && this.state.clipId === clip.id) {
      if (this.state.playing) this.audio.pause();
      else this.play(this.audio);
      return;
    }
    this.stop();
    const audio = new Audio(URL.createObjectURL(clip.audio));
    this.audio = audio;
    this.set({ ...STOPPED, clipId: clip.id });
    const update = (change: Partial<VoiceClipPlayback>) => {
      if (this.audio === audio) this.set({ ...this.state, ...change });
    };
    audio.onplaying = () => update({ playing: true, error: '' });
    audio.onpause = () => update({ playing: false });
    audio.ontimeupdate = () => update({ positionMs: audio.currentTime * 1000 });
    audio.onended = () => {
      audio.currentTime = 0;
      update({ playing: false, positionMs: 0 });
    };
    audio.onerror = () =>
      update({ playing: false, error: 'This browser cannot play the recording.' });
    this.play(audio);
  }

  /** Stops this recording, or any when none is named. */
  stop(clipId = this.state.clipId): void {
    if (!this.audio || clipId !== this.state.clipId) return;
    const { audio } = this;
    this.audio = null;
    audio.pause();
    URL.revokeObjectURL(audio.src);
    this.set(STOPPED);
  }

  private play(audio: HTMLAudioElement): void {
    audio.play().catch((cause: unknown) => {
      // Stopped before it began: whoever stopped it knows.
      if (this.audio !== audio || (cause instanceof DOMException && cause.name === 'AbortError'))
        return;
      this.set({
        ...this.state,
        playing: false,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    });
  }

  private set(state: VoiceClipPlayback): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

export const voiceClipPlayer = new VoiceClipPlayer();
