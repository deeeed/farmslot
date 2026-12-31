/** Something that records. */
export interface MicHolder {
  /** Gives the microphone up. Resolves once the recorder is stopped, whatever state it was in. */
  yieldMic: () => Promise<void>;
}

/**
 * Who has the microphone. The device has one recorder, so a recording that starts takes it from
 * the one before and waits until that one has stopped.
 */
export class ActiveMic {
  private holder: MicHolder | null = null;
  private handover: Promise<void> = Promise.resolve();

  /** Resolves when `next` may open the recorder. A later `take` can ask it to yield before that. */
  take(next: MicHolder): Promise<void> {
    const previous = this.holder;
    this.holder = next;
    if (!previous || previous === next) return this.handover;
    const done = this.handover.then(() => previous.yieldMic());
    // `next` gets a failure to stop; whoever comes after it tries again.
    this.handover = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }
}

/** One instance: the chat composer, the annotator and every dictated field share it. */
export const activeMic = new ActiveMic();
