import type { VideoPlayer, VideoPlayerEvents } from 'expo-video';

export type VoiceClipPlayerEvents = Pick<
  VideoPlayerEvents,
  'playingChange' | 'timeUpdate' | 'playToEnd' | 'statusChange'
>;

export type VoiceClipPlayer = Pick<
  VideoPlayer,
  'play' | 'pause' | 'release' | 'currentTime' | 'timeUpdateEventInterval'
> & {
  addListener<Name extends keyof VoiceClipPlayerEvents>(
    name: Name,
    listener: VoiceClipPlayerEvents[Name],
  ): unknown;
};

export interface VoiceClipPlaybackState {
  clipId: string | null;
  playing: boolean;
  positionMs: number;
  error: string | null;
}

const IDLE: VoiceClipPlaybackState = {
  clipId: null,
  playing: false,
  positionMs: 0,
  error: null,
};

/** Plays one clip at a time; starting another stops the first. */
export class VoiceClipPlayback {
  private state = IDLE;
  private player: VoiceClipPlayer | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly createPlayer: (fileUri: string) => VoiceClipPlayer) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceClipPlaybackState => this.state;

  toggle(clip: { id: string; fileUri: string }): void {
    if (this.player && this.state.clipId === clip.id) {
      // Set first: the player reports the change itself, on some platforms before it returns.
      const playing = !this.state.playing;
      this.update({ playing });
      if (playing) this.player.play();
      else this.player.pause();
      return;
    }
    this.stop();
    const player = this.createPlayer(clip.fileUri);
    this.player = player;
    player.timeUpdateEventInterval = 0.25;
    player.addListener('playingChange', ({ isPlaying }) => {
      if (this.player === player) this.update({ playing: isPlaying });
    });
    player.addListener('timeUpdate', ({ currentTime }) => {
      if (this.player === player) this.update({ positionMs: currentTime * 1000 });
    });
    player.addListener('playToEnd', () => {
      if (this.player === player) this.stop();
    });
    player.addListener('statusChange', ({ status, error }) => {
      if (this.player !== player || status !== 'error') return;
      this.stop();
      this.update({ clipId: clip.id, error: error?.message ?? 'This recording cannot be played.' });
    });
    this.update({ clipId: clip.id, playing: true, positionMs: 0, error: null });
    player.play();
  }

  /** Releases the player. With an id, only when that clip is the one loaded. */
  stop(clipId?: string): void {
    if (clipId !== undefined && this.state.clipId !== clipId) return;
    const player = this.player;
    this.player = null;
    if (player) {
      player.pause();
      player.release();
    }
    if (this.state !== IDLE) {
      this.state = IDLE;
      this.notify();
    }
  }

  private update(change: Partial<VoiceClipPlaybackState>): void {
    this.state = { ...this.state, ...change };
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
