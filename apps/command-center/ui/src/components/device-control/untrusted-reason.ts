// Asks the node once per untrusted picture why it refuses input there.

/**
 * `picture` names the control session and the geometry asked about. An answer about any other picture is dropped: it must not touch a gesture on
 * the picture that replaced it, nor the session of another device.
 */
export class UntrustedReasonProbe {
  private picture: string | null = null;

  constructor(private readonly onRefused: (error: unknown) => void) {}

  /** The picture is trusted, or nobody here controls it. */
  clear(): void {
    this.picture = null;
  }

  ask(picture: string, send: () => Promise<unknown>): void {
    if (picture === this.picture) return;
    this.picture = picture;
    send().catch((error: unknown) => {
      if (this.picture === picture) this.onRefused(error);
    });
  }
}
