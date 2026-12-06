import type { InteractiveMediaItem } from '@farmslot/protocol';

import type {
  FocusableHandle,
  MediaPinScope,
  NativeInteractiveCardHost,
} from './native-interactive-card-types.js';

export function handleCardLightboxKeydown(
  host: NativeInteractiveCardHost,
  event: KeyboardEvent,
): void {
  if (!host.lightboxItem) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    host.closeLightbox();
    return;
  }
  if (event.key !== 'Tab') return;

  const dialog = host.shadowRoot?.querySelector<HTMLElement>(
    '[data-testid="interactive-media-lightbox"]',
  );
  if (!dialog) return;

  const focusables = [
    ...dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], video[controls], [tabindex]:not([tabindex="-1"])',
    ),
  ];
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }

  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active =
    typeof HTMLElement !== 'undefined' && host.shadowRoot?.activeElement instanceof HTMLElement
      ? host.shadowRoot.activeElement
      : null;

  if (event.shiftKey) {
    if (!active || active === first || !dialog.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (!active || active === last || !dialog.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

export function openCardLightbox(
  host: NativeInteractiveCardHost,
  item: InteractiveMediaItem,
  scope?: MediaPinScope,
  trigger?: FocusableHandle | null,
): void {
  host.lightboxTrigger =
    trigger ??
    (typeof HTMLElement !== 'undefined' && host.shadowRoot?.activeElement instanceof HTMLElement
      ? host.shadowRoot.activeElement
      : null);
  host.lightboxScope = scope;
  host.lightboxMediaFailed = false;
  host.lightboxItem = item;
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', host.handleLightboxKeydown);
  }
  void host.updateComplete.then(() => {
    const closeBtn = host.shadowRoot?.querySelector<HTMLButtonElement>(
      '[data-testid="interactive-media-lightbox-close"]',
    );
    closeBtn?.focus();
  });
}

export function closeCardLightbox(host: NativeInteractiveCardHost, restoreFocus = true): void {
  const trigger = host.lightboxTrigger;
  host.lightboxItem = null;
  host.lightboxScope = undefined;
  host.lightboxMediaFailed = false;
  host.lightboxTrigger = null;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', host.handleLightboxKeydown);
  }
  if (restoreFocus && trigger && typeof trigger.focus === 'function') {
    trigger.focus();
  }
}

export function markCardMediaFailed(host: NativeInteractiveCardHost, mediaKey: string): void {
  if (host.failedMediaKeys.has(mediaKey)) return;
  const next = new Set(host.failedMediaKeys);
  next.add(mediaKey);
  host.failedMediaKeys = next;
}

export function clearCardMediaFailed(host: NativeInteractiveCardHost, mediaKey: string): void {
  if (!host.failedMediaKeys.has(mediaKey)) return;
  const next = new Set(host.failedMediaKeys);
  next.delete(mediaKey);
  host.failedMediaKeys = next;
}
