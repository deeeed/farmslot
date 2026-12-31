export type ToastTone = 'info' | 'success' | 'warning' | 'error';

/** `bottom` answers a tap in place, near the thumb; notices from elsewhere stay at the top. */
export type ToastPlacement = 'top' | 'bottom';

export interface ToastInput {
  title: string;
  message?: string;
  /** Defaults to `info`. */
  tone?: ToastTone;
  /** Milliseconds before the toast hides itself; defaults by tone. */
  durationMs?: number;
  /** Defaults to `top`. */
  placement?: ToastPlacement;
}

export interface Toast {
  id: number;
  title: string;
  message?: string;
  tone: ToastTone;
  placement: ToastPlacement;
}

export interface ToastTimers<Handle> {
  schedule: (run: () => void, ms: number) => Handle;
  cancel: (handle: Handle) => void;
}

const realTimers: ToastTimers<ReturnType<typeof setTimeout>> = {
  schedule: (run, ms) => setTimeout(run, ms),
  cancel: (handle) => clearTimeout(handle),
};

/** Errors and warnings stay up longer: they usually carry text worth reading. */
const DEFAULT_DURATION_MS: Record<ToastTone, number> = {
  info: 3500,
  success: 3000,
  warning: 6000,
  error: 6000,
};

/** Older toasts give way so a burst never covers the screen. */
export const MAX_VISIBLE_TOASTS = 3;

export interface ToastController {
  show(input: ToastInput): number;
  dismiss(id: number): void;
  /** Drops every toast and cancels its timer. */
  clear(): void;
  getSnapshot(): readonly Toast[];
  subscribe(listener: () => void): () => void;
}

export function createToastController<Handle>(timers: ToastTimers<Handle>): ToastController {
  let toasts: readonly Toast[] = [];
  let nextId = 1;
  const handles = new Map<number, Handle>();
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());

  const drop = (ids: readonly number[]) => {
    for (const id of ids) {
      const handle = handles.get(id);
      if (handle !== undefined) timers.cancel(handle);
      handles.delete(id);
    }
  };

  const dismiss = (id: number) => {
    if (!toasts.some((toast) => toast.id === id)) return;
    drop([id]);
    toasts = toasts.filter((toast) => toast.id !== id);
    emit();
  };

  return {
    show(input) {
      const tone = input.tone ?? 'info';
      const toast: Toast = {
        id: nextId++,
        title: input.title,
        message: input.message,
        tone,
        placement: input.placement ?? 'top',
      };
      const next = [...toasts, toast];
      const overflow = next.slice(0, Math.max(0, next.length - MAX_VISIBLE_TOASTS));
      drop(overflow.map((entry) => entry.id));
      toasts = next.slice(overflow.length);
      handles.set(
        toast.id,
        timers.schedule(() => dismiss(toast.id), input.durationMs ?? DEFAULT_DURATION_MS[tone]),
      );
      emit();
      return toast.id;
    },
    dismiss,
    clear() {
      if (toasts.length === 0) return;
      drop(toasts.map((toast) => toast.id));
      toasts = [];
      emit();
    },
    getSnapshot: () => toasts,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The imperative API over one controller: `showToast` plus a short call per tone. */
export function createToastApi(controller: ToastController) {
  const tone =
    (value: ToastTone) =>
    (title: string, message?: string): number =>
      controller.show({ tone: value, title, message });
  return {
    /** Shows a non-blocking notice; returns its id for an early `dismissToast`. */
    showToast: (input: ToastInput): number => controller.show(input),
    dismissToast: (id: number): void => controller.dismiss(id),
    toast: {
      info: tone('info'),
      success: tone('success'),
      warn: tone('warning'),
      error: tone('error'),
    },
  };
}

/** The app-wide toast queue that `<ToastHost>` renders. */
export const toastController = createToastController(realTimers);
