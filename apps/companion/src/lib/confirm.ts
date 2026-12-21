export type ConfirmButtonStyle = 'default' | 'cancel' | 'destructive';

export interface ConfirmButton {
  text: string;
  style?: ConfirmButtonStyle;
  onPress?: () => void;
}

export interface ConfirmRequest {
  title: string;
  message?: string;
  /** Defaults to a single `OK`. */
  buttons?: readonly ConfirmButton[];
}

export interface ActiveConfirm {
  id: number;
  title: string;
  message?: string;
  buttons: readonly ConfirmButton[];
  /**
   * A backdrop tap, swipe or Back counts as the cancel button, or as the only button of a notice.
   * Otherwise the sheet stays up until a button is picked.
   */
  dismissible: boolean;
  /** A choice was made and the sheet is sliding out; the next request waits for `finish`. */
  closing: boolean;
}

interface Entry {
  id: number;
  request: ConfirmRequest;
  settle: (button: ConfirmButton | null) => void;
}

export interface ConfirmController {
  /** Queues a request; resolves with the chosen button, or `null` when the queue was reset. */
  request(request: ConfirmRequest): Promise<ConfirmButton | null>;
  /** The user picked `buttons[index]` of request `id`. */
  choose(id: number, index: number): void;
  /** The user dismissed request `id` without picking: it counts as its cancel button. */
  cancel(id: number): void;
  /** Request `id` has left the screen; the next one may show. */
  finish(id: number): void;
  /** Drops every request without running a button. */
  reset(): void;
  getSnapshot(): ActiveConfirm | null;
  subscribe(listener: () => void): () => void;
}

const DEFAULT_BUTTONS: readonly ConfirmButton[] = [{ text: 'OK' }];

export function createConfirmController(): ConfirmController {
  let queue: Entry[] = [];
  let closing = false;
  let snapshot: ActiveConfirm | null = null;
  let nextId = 1;
  const listeners = new Set<() => void>();

  const publish = () => {
    const head = queue[0];
    const buttons = head?.request.buttons?.length ? head.request.buttons : DEFAULT_BUTTONS;
    snapshot = head
      ? {
          id: head.id,
          title: head.request.title,
          message: head.request.message,
          buttons,
          dismissible: buttons.length === 1 || buttons.some((button) => button.style === 'cancel'),
          closing,
        }
      : null;
    listeners.forEach((listener) => listener());
  };

  const settleHead = (id: number, pick: (buttons: readonly ConfirmButton[]) => number) => {
    const head = queue[0];
    if (!snapshot || !head || head.id !== id || closing) return;
    const button = snapshot.buttons[pick(snapshot.buttons)] ?? null;
    closing = true;
    publish();
    head.settle(button);
    button?.onPress?.();
  };

  return {
    request(request) {
      return new Promise((settle) => {
        queue.push({ id: nextId++, request, settle });
        if (queue.length === 1) publish();
      });
    },
    choose(id, index) {
      settleHead(id, () => index);
    },
    cancel(id) {
      if (snapshot?.id !== id || !snapshot.dismissible) return;
      settleHead(id, (buttons) =>
        buttons.length === 1 ? 0 : buttons.findIndex((button) => button.style === 'cancel'),
      );
    },
    finish(id) {
      if (queue[0]?.id !== id || !closing) return;
      queue = queue.slice(1);
      closing = false;
      publish();
    },
    reset() {
      const dropped = queue;
      queue = [];
      closing = false;
      publish();
      dropped.forEach((entry) => entry.settle(null));
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface ConfirmActionOptions {
  title: string;
  message?: string;
  confirmText: string;
  cancelText?: string;
  destructive?: boolean;
}

/** The imperative API over one controller. */
export function createConfirmApi(controller: ConfirmController) {
  /**
   * Asks the user to pick one of `buttons` (default a single `OK`), in a sheet that waits its turn
   * behind earlier requests. Each button's `onPress` runs as it is picked; the promise resolves
   * with that button.
   */
  const showConfirm = (
    title: string,
    message?: string,
    buttons?: readonly ConfirmButton[],
  ): Promise<ConfirmButton | null> => controller.request({ title, message, buttons });

  /** Resolves `true` only when the user picks the confirm button. */
  const confirmAction = async (options: ConfirmActionOptions): Promise<boolean> => {
    const confirm: ConfirmButton = {
      text: options.confirmText,
      style: options.destructive ? 'destructive' : 'default',
    };
    const picked = await showConfirm(options.title, options.message, [
      { text: options.cancelText ?? 'Cancel', style: 'cancel' },
      confirm,
    ]);
    return picked === confirm;
  };
  return { showConfirm, confirmAction };
}

/** The app-wide confirmation queue that `<ConfirmSheet>` renders, one request at a time. */
export const confirmController = createConfirmController();
