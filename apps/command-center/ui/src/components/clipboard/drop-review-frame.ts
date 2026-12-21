import type { DropReviewEvent, DropReviewGrant } from '@farmslot/protocol';

import { loadDropReviewGrant } from '../shared/gateway-media-src.js';

import { type DropReviewBreak, DropReviewBridge } from './drop-review-bridge.js';

const READY_MS = 20_000;
/** After the frame loaded: it reports earlier than that, unless it is an error page. */
const READY_LOADED_MS = 2000;

const BROKEN: Record<DropReviewBreak, string> = {
  protocol: 'The static copy sent something unexpected and was closed.',
  flood: 'The static copy sent too much and was closed.',
  navigated: 'The static copy left the drop and was closed.',
};

export interface DropVersion {
  id: string;
  sha256: string;
}

/** One review frame, from its grant to its teardown. A torn-down frame is never reused. */
export class DropReviewFrame {
  /** Set once the grant is here; the host then renders the frame. */
  url = '';
  error = '';
  private readonly abort = new AbortController();
  private bridge?: DropReviewBridge;
  private readyTimer?: ReturnType<typeof setTimeout>;

  constructor(
    drop: DropVersion,
    private readonly on: {
      changed(): void;
      open(frame: DropReviewFrame): void;
      event(event: DropReviewEvent): void;
    },
    loadGrant = loadDropReviewGrant,
  ) {
    void loadGrant(drop, this.abort.signal).then(
      (grant) => {
        if (!this.abort.signal.aborted) this.show(grant);
      },
      (error: unknown) => {
        if (!this.abort.signal.aborted)
          this.fail(error instanceof Error ? error.message : String(error));
      },
    );
  }

  get open(): boolean {
    return this.bridge?.open ?? false;
  }

  accept(event: MessageEvent, frame: HTMLIFrameElement | null): void {
    this.bridge?.accept(event, frame?.contentWindow);
  }

  readonly loaded = (): void => {
    this.bridge?.loaded();
    if (this.bridge && !this.open && !this.abort.signal.aborted) this.expectReady(READY_LOADED_MS);
  };

  mode(mode: 'off' | 'inspect'): void {
    this.bridge?.mode(mode);
  }

  reveal(...args: Parameters<DropReviewBridge['reveal']>): void {
    this.bridge?.reveal(...args);
  }

  close(): void {
    this.abort.abort();
    clearTimeout(this.readyTimer);
    this.bridge?.close();
    this.url = '';
  }

  private show(grant: DropReviewGrant): void {
    this.bridge = new DropReviewBridge(grant, {
      open: () => {
        clearTimeout(this.readyTimer);
        this.on.open(this);
        this.on.changed();
      },
      event: this.on.event,
      broken: (reason) => this.fail(BROKEN[reason]),
    });
    this.expectReady(READY_MS);
    this.url = grant.reviewUrl;
    this.on.changed();
  }

  private expectReady(ms: number): void {
    clearTimeout(this.readyTimer);
    this.readyTimer = setTimeout(() => this.fail('The static copy did not load.'), ms);
  }

  private fail(error: string): void {
    this.close();
    this.error = error;
    this.on.changed();
  }
}
