import {
  type DropDomTarget,
  type DropReviewCommand,
  type DropReviewEvent,
  type DropReviewGrant,
  isDropReviewReady,
  parseDropReviewEvent,
} from '@farmslot/protocol';

/** Why a bridge stopped: the frame broke the contract, sent too much, or loaded another page. */
export type DropReviewBreak = 'protocol' | 'flood' | 'navigated';

/** More than any reader can pick, or any resize can check, in the window. */
const FLOOD_MESSAGES = 80;
const FLOOD_WINDOW_MS = 5000;

type ReadyMessage = Pick<MessageEvent, 'data' | 'origin' | 'source' | 'ports'>;

/**
 * The host's end of one review frame load. It trusts one `ready`, from that frame's window, with
 * an opaque origin and the load's nonce, drop and version; then only the port it carried.
 */
export class DropReviewBridge {
  private port?: MessagePort;
  private closed = false;
  private loads = 0;
  private windowStart = 0;
  private received = 0;

  constructor(
    private readonly grant: Pick<DropReviewGrant, 'nonce' | 'dropId' | 'sha256'>,
    private readonly on: {
      open(): void;
      event(event: DropReviewEvent): void;
      broken(reason: DropReviewBreak): void;
    },
    private readonly now = Date.now,
  ) {}

  get open(): boolean {
    return this.port !== undefined;
  }

  /** Takes the frame's `ready`; anything else, a second one included, is refused. */
  accept(message: ReadyMessage, frame: MessageEventSource | null | undefined): boolean {
    if (!frame || message.source !== frame) return false;
    const [port] = message.ports;
    if (
      this.closed ||
      this.port ||
      message.origin !== 'null' ||
      message.ports.length !== 1 ||
      !isDropReviewReady(message.data, this.grant)
    ) {
      for (const refused of message.ports) refused.close();
      return false;
    }
    this.port = port;
    port.onmessage = ({ data }) => this.receive(data);
    this.on.open();
    return true;
  }

  /** The frame finished a load. The first is the review; another page would be a navigation. */
  loaded(): void {
    this.loads += 1;
    if (this.loads > 1) this.fail('navigated');
  }

  mode(mode: 'off' | 'inspect'): void {
    this.send({ v: 1, kind: 'mode', mode });
  }

  reveal(ref: number, target: DropDomTarget): void {
    this.send({ v: 1, kind: 'reveal', ref, target });
  }

  close(): void {
    this.closed = true;
    if (this.port) this.port.onmessage = null;
    this.port?.close();
    this.port = undefined;
  }

  private send(command: DropReviewCommand): void {
    this.port?.postMessage(command);
  }

  private receive(data: unknown): void {
    if (this.closed) return;
    const now = this.now();
    if (now - this.windowStart > FLOOD_WINDOW_MS) {
      this.windowStart = now;
      this.received = 0;
    }
    this.received += 1;
    if (this.received > FLOOD_MESSAGES) return this.fail('flood');
    const event = parseDropReviewEvent(data);
    if (event) this.on.event(event);
    else this.fail('protocol');
  }

  private fail(reason: DropReviewBreak): void {
    if (this.closed) return;
    this.close();
    this.on.broken(reason);
  }
}
