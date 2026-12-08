import type { PropertyValues } from 'lit';

import {
  type InteractiveCardLink,
  type InteractiveCardReceipt,
  type InteractiveMediaItem,
  type NativeInteractiveCard,
  resolveCommandCenterCardTarget,
} from '@farmslot/protocol';
import { createSeededDispatchPicker } from '@farmslot/review-dispatch';

import { buildCommandCenterMediaArtifactUrl, type MediaPinScope } from '../../../artifact-url.js';
import { navigateHash } from '../../../utils/url-state.js';

import type {
  NativeInteractiveCardDismissDetail,
  NativeInteractiveCardHost,
  NativeInteractiveCardNavigateDetail,
} from './native-interactive-card-types.js';

export function currentCardIdentity(host: NativeInteractiveCardHost): string {
  return host.card ? `${host.cardKey}::${JSON.stringify(host.card)}` : '';
}

function resetLocalCardState(host: NativeInteractiveCardHost): void {
  host.selectedOptions = new Map();
  host.customInputs = new Map();
  host.expandedDiffPaths = new Set();
  host.failedMediaKeys = new Set();
  host.closeLightbox(false);
  host.gateNote = '';
  host.confirmNote = '';
  host.localReceipt = undefined;
  host.localNotifiedChat = false;
  host.error = '';
}

function seedDispatchFields(host: NativeInteractiveCardHost): void {
  if (host.card?.kind === 'dispatch') {
    host.project = host.card.project ?? '';
    host.task = host.card.task ?? '';
    host.flow = host.card.flow ?? '';
    host.machine = host.card.machine ?? '';
    host.targetSlot = host.card.slot ?? '';
    host.transport = host.card.transport ?? '';
    host.executionTemplateId = host.card.executionTemplateId ?? '';
    host.qaProfileId = host.card.qaProfileId ?? '';
    host.dispatchPicker = createSeededDispatchPicker(host.card, host.modelCatalog);
  } else {
    host.dispatchPicker = undefined;
  }
}

export function syncCardWillUpdate(
  host: NativeInteractiveCardHost,
  changed: PropertyValues<NativeInteractiveCardHost>,
): void {
  if (changed.has('receipt')) {
    const previous = changed.get('receipt') as InteractiveCardReceipt | undefined;
    const clearedTransient =
      !host.receipt &&
      ((previous?.phase === 'queued' && host.localReceipt?.phase === 'queued') ||
        (previous?.phase === 'dispatching' && host.localReceipt?.phase === 'dispatching'));
    if (clearedTransient) {
      host.localReceipt = undefined;
    }
  }
  if (changed.has('card') || changed.has('cardKey')) {
    const nextIdentity = currentCardIdentity(host);
    if (nextIdentity !== host.seededCardIdentity) {
      host.seededCardIdentity = nextIdentity;
      resetLocalCardState(host);
      seedDispatchFields(host);
    }
  } else if (changed.has('modelCatalog') && host.modelCatalog && host.dispatchPicker) {
    host.dispatchPicker.setCatalog(host.modelCatalog);
  }
}

export function resolveCardArtifactUrl(
  host: NativeInteractiveCardHost,
  item: InteractiveMediaItem,
  scope?: MediaPinScope,
): string {
  if (host.resolveArtifactUrl) {
    const effectiveItem: InteractiveMediaItem = {
      ...item,
      ...(item.bundleDigest || scope?.bundleDigest
        ? { bundleDigest: item.bundleDigest ?? scope?.bundleDigest }
        : {}),
      ...(item.decisionId || scope?.decisionId
        ? { decisionId: item.decisionId ?? scope?.decisionId }
        : {}),
    };
    return host.resolveArtifactUrl(effectiveItem);
  }
  return buildCommandCenterMediaArtifactUrl(item, scope);
}

export function handleCardNavigateLink(
  host: NativeInteractiveCardHost,
  event: MouseEvent,
  card: NativeInteractiveCard,
  link: InteractiveCardLink,
): void {
  const hash = resolveCommandCenterCardTarget(link.target);
  host.dispatchEvent(
    new CustomEvent<NativeInteractiveCardNavigateDetail>('card-navigate', {
      detail: { card, link, hash },
      bubbles: true,
      composed: true,
    }),
  );
  if (host.onNavigate) {
    event.preventDefault();
    host.onNavigate(link.target, hash);
    return;
  }
  if (typeof location !== 'undefined') {
    event.preventDefault();
    navigateHash(hash);
  }
}

export function dismissInteractiveCard(
  host: NativeInteractiveCardHost,
  card: NativeInteractiveCard,
): void {
  const canDismiss =
    card.kind === 'visual'
      ? host.phase !== 'dismissed' && host.phase !== 'queued'
      : host.phase === 'open';
  if (!canDismiss || host.submitting || host.dispatching) return;
  host.localReceipt = { phase: 'dismissed' };
  host.error = '';
  host.dispatchEvent(
    new CustomEvent<NativeInteractiveCardDismissDetail>('card-dismiss', {
      detail: { card },
      bubbles: true,
      composed: true,
    }),
  );
}
