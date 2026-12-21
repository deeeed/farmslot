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
  /** `false` keeps the sheet up until a button is picked, even with a cancel button. */
  dismissible?: boolean;
}

export interface ConfirmOptions {
  dismissible?: boolean;
}

export interface ActiveConfirm {
  id: number;
  title: string;
  message?: string;
  buttons: readonly ConfirmButton[];
  /**
   * A backdrop tap, swipe or Back counts as the cancel button, or closes a notice whose only button
   * does nothing. Otherwise the sheet stays up until a button is picked.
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
  /** Queues a request; resolves with the chosen button, or `null` when none was picked. */
  request(request: ConfirmRequest): Promise<ConfirmButton | null>;
  /** The user picked `buttons[index]` of request `id`. */
  choose(id: number, index: number): void;
  /** The user dismissed request `id` without picking: it counts as its cancel button, if any. */
  cancel(id: number): void;
  /** Request `id` has left the screen; the next one may show. */
  finish(id: number): void;
  /** Drops every request without running a button. */
  reset(): void;
  /**
   * Android Back while a request is up: dismisses it when it can be dismissed. Returns whether a
   * request was up, in which case Back is spent and must not also close what lies beneath.
   */
  back(): boolean;
  getSnapshot(): ActiveConfirm | null;
  subscribe(listener: () => void): () => void;
}

const DEFAULT_BUTTONS: readonly ConfirmButton[] = [{ text: 'OK' }];

const cancelIndex = (buttons: readonly ConfirmButton[]) =>
  buttons.findIndex((button) => button.style === 'cancel');

/** A dismissal may stand for the cancel button, or close a notice whose lone button runs nothing. */
function dismissibleByDefault(buttons: readonly ConfirmButton[]): boolean {
  const [only] = buttons;
  if (cancelIndex(buttons) >= 0) return true;
  return buttons.length === 1 && !only.onPress && only.style !== 'destructive';
}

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
          dismissible: head.request.dismissible ?? dismissibleByDefault(buttons),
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

  const cancel = (id: number) => {
    if (snapshot?.id !== id || !snapshot.dismissible) return;
    settleHead(id, cancelIndex);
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
    cancel,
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
    back() {
      if (!snapshot) return false;
      if (snapshot.dismissible && !closing) cancel(snapshot.id);
      return true;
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
   * with that button, or `null` when the sheet closed without a pick.
   */
  const showConfirm = (
    title: string,
    message?: string,
    buttons?: readonly ConfirmButton[],
    options: ConfirmOptions = {},
  ): Promise<ConfirmButton | null> =>
    controller.request({ title, message, buttons, dismissible: options.dismissible });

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
