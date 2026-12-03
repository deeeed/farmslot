import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  deriveInteractiveCardPhase,
  type FlowType,
  formatChoiceCardReply,
  formatConfirmCardReply,
  formatDispatchCardReply,
  formatReviewGateCardReply,
  type InteractiveCardLink,
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveChoiceCard,
  type InteractiveChoiceQuestion,
  type InteractiveDiffFile,
  type InteractiveDispatchCard,
  type InteractiveDispatchSelection,
  type InteractiveMediaItem,
  type InteractiveReviewClaimVerdict,
  type NativeInteractiveCard,
  resolveCompanionCardTarget,
  resolveConfirmCardLabels,
} from '@farmslot/protocol';
import {
  defaultModelForRunner,
  type ReviewDispatchCatalog,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import { ArtifactImage } from '../../../components/ArtifactImage';
import {
  type ArtifactHttpHeaders,
  artifactUrl,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
} from '../../../lib/artifact-url';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';

import { NativeVisualCard } from './NativeVisualCard';

const FLOW_TYPES: readonly FlowType[] = [
  'fix-bug',
  'review-pr',
  'dev',
  'qa',
  'pr-complete',
  'update-branch',
];

function summarizeChoiceAnswers(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]>,
): string {
  const parts: string[] = [];
  for (const question of card.questions) {
    const picked = (answers.get(question.id) ?? []).map((item) => item.trim()).filter(Boolean);
    if (picked.length > 0) parts.push(picked.join(', '));
  }
  return parts.join(' · ') || 'Submitted';
}

function summarizeDispatchSelection(selection: InteractiveDispatchSelection): string {
  const parts = [
    selection.project?.trim(),
    selection.task?.trim(),
    selection.flow?.trim(),
    [selection.runner?.trim(), selection.model?.trim(), selection.effort?.trim()]
      .filter(Boolean)
      .join(' / '),
    selection.slot?.trim() || selection.machine?.trim(),
  ].filter(Boolean);
  return parts.join(' · ') || 'Confirmed defaults';
}

function createSeededDispatchPicker(
  card: InteractiveDispatchCard,
  catalog?: ReviewDispatchCatalog,
): ReviewDispatchViewModel {
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    ...(catalog ? { catalog } : {}),
  });
  const row = picker.rows[0];
  if (!row) return picker;

  const requestedRunner = card.runner?.trim();
  if (requestedRunner && picker.catalog.runners.some((entry) => entry.id === requestedRunner)) {
    try {
      picker.setRunner(row.id, requestedRunner);
    } catch {
      // Keep default runner when catalog rejects the hint.
    }
  }
  const requestedModel = card.model?.trim();
  if (requestedModel) {
    try {
      picker.setModel(row.id, requestedModel);
    } catch {
      // Keep runner default model.
    }
  }
  const requestedEffort = card.effort?.trim();
  if (
    requestedEffort &&
    picker.effortChoices(row.id).some((choice) => choice.value === requestedEffort)
  ) {
    try {
      picker.setEffort(row.id, requestedEffort);
    } catch {
      // Keep default effort.
    }
  }
  return picker;
}

export type CompanionCardSubmitOutcome =
  | boolean
  | { status: 'submitted' }
  | { status: 'queued'; commandId: string }
  | { status: 'failed' };

export interface CompanionMediaPinScope {
  bundleDigest?: string;
  decisionId?: string;
}

/** Build the authenticated Companion artifact URL with explicit task-relative pinning. */
export function buildCompanionMediaArtifactUrl(
  gatewayUrl: string,
  item: InteractiveMediaItem,
  scope?: CompanionMediaPinScope,
): string {
  const bundleDigest = item.bundleDigest ?? scope?.bundleDigest;
  const decisionId = item.decisionId ?? scope?.decisionId;
  let url = artifactUrl(
    gatewayUrl,
    item.runId,
    item.artifactPath,
    CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
    undefined,
    bundleDigest,
  );
  if (decisionId) {
    url = `${url}${url.includes('?') ? '&' : '?'}decisionId=${encodeURIComponent(decisionId)}`;
  }
  if (item.sha256) {
    url = `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(item.sha256)}`;
  }
  return url;
}

export interface NativeInteractiveCardProps {
  card: NativeInteractiveCard;
  cardKey: string;
  disabled?: boolean;
  superseded?: boolean;
  receipt?: InteractiveCardReceipt;
  modelCatalog?: ReviewDispatchCatalog;
  discoverModels?: boolean;
  onSubmitReply?: (
    replyText: string,
    summary: string,
  ) => Promise<CompanionCardSubmitOutcome> | CompanionCardSubmitOutcome;
  onDismiss?: () => void;
  onNavigate?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
  resolveArtifactUrl?: (item: InteractiveMediaItem) => string;
}

export function NativeInteractiveCard({
  card,
  cardKey,
  disabled = false,
  superseded = false,
  receipt,
  modelCatalog,
  discoverModels = true,
  onSubmitReply,
  onDismiss,
  onNavigate,
  onOpenMediaItem,
  gatewayUrl,
  artifactAuthHeaders,
  resolveArtifactUrl,
}: NativeInteractiveCardProps) {
  const [localReceipt, setLocalReceipt] = useState<InteractiveCardReceipt>();
  const [selectedOptions, setSelectedOptions] = useState<Map<string, string[]>>(() => new Map());
  const [customInputs, setCustomInputs] = useState<Map<string, string>>(() => new Map());
  const [expandedDiffPaths, setExpandedDiffPaths] = useState<Set<string>>(() => new Set());
  const [failedMediaKeys, setFailedMediaKeys] = useState<Set<string>>(() => new Set());
  const [lightboxMediaFailed, setLightboxMediaFailed] = useState(false);
  const [lightboxItem, setLightboxItem] = useState<{
    item: InteractiveMediaItem;
    scope?: CompanionMediaPinScope;
  } | null>(null);
  const [gateNote, setGateNote] = useState('');
  const [confirmNote, setConfirmNote] = useState('');
  const [project, setProject] = useState(card.kind === 'dispatch' ? (card.project ?? '') : '');
  const [task, setTask] = useState(card.kind === 'dispatch' ? (card.task ?? '') : '');
  const [flow, setFlow] = useState(card.kind === 'dispatch' ? (card.flow ?? '') : '');
  const [machine, setMachine] = useState(card.kind === 'dispatch' ? (card.machine ?? '') : '');
  const [slot, setSlot] = useState(card.kind === 'dispatch' ? (card.slot ?? '') : '');
  const [, setPickerTick] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const cardSignature = useMemo(() => JSON.stringify(card), [card]);
  const cardIdentity = `${cardKey}::${cardSignature}`;
  const cardRef = useRef(card);
  cardRef.current = card;

  const mountedIdentityRef = useRef<string | null>(cardIdentity);
  mountedIdentityRef.current = cardIdentity;
  useEffect(() => {
    mountedIdentityRef.current = cardIdentity;
    return () => {
      mountedIdentityRef.current = null;
    };
  }, [cardIdentity]);

  const seededIdentityRef = useRef(cardIdentity);
  useEffect(() => {
    if (seededIdentityRef.current === cardIdentity) return;
    seededIdentityRef.current = cardIdentity;
    const currentCard = cardRef.current;
    setLocalReceipt(undefined);
    setSelectedOptions(new Map());
    setCustomInputs(new Map());
    setExpandedDiffPaths(new Set());
    setFailedMediaKeys(new Set());
    setLightboxMediaFailed(false);
    setLightboxItem(null);
    setGateNote('');
    setConfirmNote('');
    setProject(currentCard.kind === 'dispatch' ? (currentCard.project ?? '') : '');
    setTask(currentCard.kind === 'dispatch' ? (currentCard.task ?? '') : '');
    setFlow(currentCard.kind === 'dispatch' ? (currentCard.flow ?? '') : '');
    setMachine(currentCard.kind === 'dispatch' ? (currentCard.machine ?? '') : '');
    setSlot(currentCard.kind === 'dispatch' ? (currentCard.slot ?? '') : '');
    setSubmitting(false);
    setError('');
  }, [cardIdentity]);

  const previousReceiptPhaseRef = useRef(receipt?.phase);
  useEffect(() => {
    if (previousReceiptPhaseRef.current === 'queued' && !receipt) {
      setLocalReceipt((current) => (current?.phase === 'queued' ? undefined : current));
    }
    previousReceiptPhaseRef.current = receipt?.phase;
  }, [receipt]);

  const dispatchPicker = useMemo(() => {
    const currentCard = cardRef.current;
    return currentCard.kind === 'dispatch'
      ? createSeededDispatchPicker(currentCard, modelCatalog)
      : undefined;
  }, [cardIdentity, modelCatalog]);

  const effectiveReceipt =
    localReceipt?.phase === 'dismissed' ? localReceipt : (receipt ?? localReceipt);
  const phase = deriveInteractiveCardPhase({
    receipt: effectiveReceipt,
    superseded,
  });
  const locked = phase !== 'open' || disabled || submitting;

  const handleDismiss = () => {
    const canDismiss =
      card.kind === 'visual' ? phase !== 'dismissed' && phase !== 'queued' : phase === 'open';
    if (!canDismiss || submitting) return;
    setLocalReceipt({ phase: 'dismissed' });
    setError('');
    onDismiss?.();
  };

  const emitReply = async (replyText: string, summary: string): Promise<boolean> => {
    const submitLocked =
      card.kind === 'visual'
        ? disabled || submitting || phase === 'dismissed' || phase === 'queued'
        : locked;
    if (submitLocked) return false;
    const originIdentity = cardIdentity;
    setSubmitting(true);
    setError('');
    try {
      let nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary };
      if (onSubmitReply) {
        const outcome = await onSubmitReply(replyText, summary);
        if (mountedIdentityRef.current !== originIdentity) return false;
        if (outcome === false || (typeof outcome === 'object' && outcome.status === 'failed')) {
          setError('Could not send selection. Check session status and try again.');
          return false;
        }
        if (typeof outcome === 'object' && outcome.status === 'queued') {
          nextReceipt = { phase: 'queued', commandId: outcome.commandId, summary };
        }
      }
      if (mountedIdentityRef.current !== originIdentity) return false;
      setLocalReceipt(nextReceipt);
      return true;
    } catch (cause) {
      if (mountedIdentityRef.current === originIdentity) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
      return false;
    } finally {
      if (mountedIdentityRef.current === originIdentity) {
        setSubmitting(false);
      }
    }
  };

  if (card.kind === 'visual' && phase !== 'dismissed') {
    return (
      <NativeVisualCard
        card={card}
        cardKey={cardKey}
        disabled={disabled}
        submitting={submitting}
        error={error}
        receipt={effectiveReceipt}
        onSendAnnotations={(replyText, summary) => emitReply(replyText, summary)}
        onDismiss={handleDismiss}
        onNavigate={onNavigate}
      />
    );
  }

  if (phase === 'queued' && effectiveReceipt?.phase === 'queued') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactQueued]}
        testID={`companion-interactive-card-queued-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillWarn}>
            <Text style={cardStyles.pillWarnText}>QUEUED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
        <Text style={cardStyles.mutedText}>Queued for next turn boundary</Text>
      </View>
    );
  }

  if (phase === 'submitted' && effectiveReceipt?.phase === 'submitted') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactSubmitted]}
        testID={`companion-interactive-card-submitted-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillOk}>
            <Text style={cardStyles.pillOkText}>SENT</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
      </View>
    );
  }

  if (phase === 'dispatching' && effectiveReceipt?.phase === 'dispatching') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactQueued]}
        testID={`companion-interactive-card-dispatching-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillWarn}>
            <Text style={cardStyles.pillWarnText}>DISPATCHING…</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
        <Text style={cardStyles.mutedText}>Creating run — waiting for gateway confirmation…</Text>
      </View>
    );
  }

  if (phase === 'dispatch-uncertain' && effectiveReceipt?.phase === 'dispatch-uncertain') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactQueued]}
        testID={`companion-interactive-card-dispatch-uncertain-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillWarn}>
            <Text style={cardStyles.pillWarnText}>STATUS UNKNOWN</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
        <Text style={cardStyles.mutedText}>
          {effectiveReceipt.message ?? 'Dispatch status unknown — check Runs before retrying'}
        </Text>
      </View>
    );
  }

  if (phase === 'dispatched' && effectiveReceipt?.phase === 'dispatched') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactSubmitted]}
        testID={`companion-interactive-card-dispatched-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillOk}>
            <Text style={cardStyles.pillOkText}>DISPATCHED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>
            {card.title} · {effectiveReceipt.runId}
          </Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
      </View>
    );
  }

  if (phase === 'dismissed') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactMuted]}
        testID={`companion-interactive-card-dismissed-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillMuted}>
            <Text style={cardStyles.pillMutedText}>DISMISSED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
      </View>
    );
  }

  if (phase === 'replaced') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactMuted]}
        testID={`companion-interactive-card-replaced-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillMuted}>
            <Text style={cardStyles.pillMutedText}>REPLACED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.mutedText}>Superseded by a newer turn</Text>
      </View>
    );
  }

  const renderLinks = (links?: readonly InteractiveCardLink[]) => {
    if (!links?.length) return null;
    return (
      <View style={cardStyles.linkList} testID={`companion-interactive-links-${cardKey}`}>
        {links.map((link, index) => {
          const resolved = resolveCompanionCardTarget(link.target);
          return (
            <Pressable
              key={`${link.label}:${index}`}
              testID={`companion-interactive-link-${cardKey}-${index}`}
              accessibilityRole="link"
              accessibilityHint={resolved.pathname}
              style={cardStyles.linkCard}
              onPress={() => onNavigate?.(link.target)}
            >
              <View style={cardStyles.linkBody}>
                <Text style={cardStyles.linkLabel}>{link.label}</Text>
                {link.description ? (
                  <Text style={cardStyles.optionDesc}>{link.description}</Text>
                ) : null}
              </View>
              <Text style={cardStyles.linkArrow}>→</Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  const effectiveMediaItem = (
    item: InteractiveMediaItem,
    scope?: CompanionMediaPinScope,
  ): InteractiveMediaItem => ({
    ...item,
    ...(item.bundleDigest || scope?.bundleDigest
      ? { bundleDigest: item.bundleDigest ?? scope?.bundleDigest }
      : {}),
    ...(item.decisionId || scope?.decisionId
      ? { decisionId: item.decisionId ?? scope?.decisionId }
      : {}),
  });

  const resolveMediaUri = (
    item: InteractiveMediaItem,
    scope?: CompanionMediaPinScope,
  ): string | undefined => {
    const pinnedItem = effectiveMediaItem(item, scope);
    if (resolveArtifactUrl) return resolveArtifactUrl(pinnedItem);
    if (!gatewayUrl) return undefined;
    return buildCompanionMediaArtifactUrl(gatewayUrl, pinnedItem);
  };

  const openTappedMediaItem = (item: InteractiveMediaItem, scope?: CompanionMediaPinScope) => {
    const pinnedItem = effectiveMediaItem(item, scope);
    if (onOpenMediaItem) {
      onOpenMediaItem(pinnedItem);
      return;
    }
    // Always open the tapped item's own run evidence, never the card-wide openTarget.
    onNavigate?.({ view: 'run', runId: pinnedItem.runId, tab: 'evidence' });
  };

  const markMediaFailed = (mediaKey: string) => {
    setFailedMediaKeys((current) => {
      if (current.has(mediaKey)) return current;
      const next = new Set(current);
      next.add(mediaKey);
      return next;
    });
  };

  const clearMediaFailed = (mediaKey: string) => {
    setFailedMediaKeys((current) => {
      if (!current.has(mediaKey)) return current;
      const next = new Set(current);
      next.delete(mediaKey);
      return next;
    });
  };

  const renderMediaStrip = (
    items: readonly InteractiveMediaItem[],
    scope?: CompanionMediaPinScope,
  ) => {
    if (!items.length) return null;
    return (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={cardStyles.mediaStrip}
        testID={`companion-interactive-media-strip-${cardKey}`}
      >
        {items.map((item, index) => {
          const uri = resolveMediaUri(item, scope);
          const mediaKey = `${item.runId}:${item.artifactPath}:${index}`;
          const failed = failedMediaKeys.has(mediaKey);
          return (
            <Pressable
              key={mediaKey}
              testID={`companion-interactive-media-item-${cardKey}-${index}`}
              accessibilityRole="button"
              style={cardStyles.mediaTile}
              onPress={() => {
                if (item.kind === 'image' && uri) {
                  setLightboxMediaFailed(false);
                  setLightboxItem({ item, scope });
                } else {
                  openTappedMediaItem(item, scope);
                }
              }}
            >
              <View style={cardStyles.mediaThumbWrap}>
                {item.kind === 'image' && uri ? (
                  <ArtifactImage
                    artifact={{
                      path: item.artifactPath,
                      ...(item.sha256 ? { sha256: item.sha256 } : {}),
                    }}
                    uri={uri}
                    authHeaders={artifactAuthHeaders}
                    style={[cardStyles.mediaThumb, failed ? cardStyles.mediaHidden : null]}
                    resizeMode="cover"
                    onLoad={() => clearMediaFailed(mediaKey)}
                    onError={() => markMediaFailed(mediaKey)}
                    onReadFailure={() => markMediaFailed(mediaKey)}
                  />
                ) : (
                  <View style={cardStyles.mediaPlaceholder}>
                    <Text style={cardStyles.mediaPlaceholderText}>
                      {item.kind === 'video' ? '▶ VIDEO' : 'IMAGE'}
                    </Text>
                  </View>
                )}
                {failed ? (
                  <View
                    style={cardStyles.mediaUnavailableOverlay}
                    testID={`companion-interactive-media-unavailable-${cardKey}-${index}`}
                  >
                    <Text style={cardStyles.mediaUnavailableText}>⚠ Media unavailable</Text>
                  </View>
                ) : null}
                <View style={cardStyles.mediaKindBadge}>
                  <Text style={cardStyles.mediaKindBadgeText}>
                    {item.kind === 'video' ? 'VIDEO' : 'IMG'}
                  </Text>
                </View>
              </View>
              <Text numberOfLines={1} style={cardStyles.mediaLabel}>
                {item.label}
              </Text>
              {item.caption ? (
                <Text numberOfLines={2} style={cardStyles.optionDesc}>
                  {item.caption}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
    );
  };

  const renderMediaModal = () => {
    if (!lightboxItem) return null;
    const { item, scope } = lightboxItem;
    const uri = resolveMediaUri(item, scope);
    return (
      <Modal
        transparent
        visible
        animationType="fade"
        onRequestClose={() => {
          setLightboxMediaFailed(false);
          setLightboxItem(null);
        }}
      >
        <View style={cardStyles.modalBackdrop} testID={`companion-interactive-lightbox-${cardKey}`}>
          <View style={cardStyles.modalDialog}>
            <View style={cardStyles.headerRow}>
              <View style={cardStyles.pillAccent}>
                <Text style={cardStyles.pillAccentText}>
                  {item.kind === 'video' ? 'VIDEO' : 'IMAGE'}
                </Text>
              </View>
              <Text style={cardStyles.compactTitle}>{item.label}</Text>
            </View>
            {item.kind === 'image' && uri ? (
              <View style={cardStyles.modalImageWrap}>
                <ArtifactImage
                  artifact={{
                    path: item.artifactPath,
                    ...(item.sha256 ? { sha256: item.sha256 } : {}),
                  }}
                  uri={uri}
                  authHeaders={artifactAuthHeaders}
                  style={[
                    cardStyles.modalImage,
                    lightboxMediaFailed ? cardStyles.mediaHidden : null,
                  ]}
                  resizeMode="contain"
                  onLoad={() => setLightboxMediaFailed(false)}
                  onError={() => setLightboxMediaFailed(true)}
                  onReadFailure={() => setLightboxMediaFailed(true)}
                />
                {lightboxMediaFailed ? (
                  <View
                    style={cardStyles.lightboxErrorOverlay}
                    testID={`companion-interactive-lightbox-error-${cardKey}`}
                  >
                    <Text style={cardStyles.mediaUnavailableText}>
                      Media artifact unavailable — unable to load {item.artifactPath}.
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : lightboxMediaFailed ? (
              <View
                style={cardStyles.lightboxError}
                testID={`companion-interactive-lightbox-error-${cardKey}`}
              >
                <Text style={cardStyles.mediaUnavailableText}>
                  Media artifact unavailable — unable to load {item.artifactPath}.
                </Text>
              </View>
            ) : null}
            {item.caption ? <Text style={cardStyles.detail}>{item.caption}</Text> : null}
            <Text style={cardStyles.mutedText}>{item.artifactPath}</Text>
            <View style={cardStyles.actionsRow}>
              <Pressable
                accessibilityRole="button"
                style={cardStyles.primaryButton}
                onPress={() => {
                  setLightboxMediaFailed(false);
                  setLightboxItem(null);
                  openTappedMediaItem(item, scope);
                }}
              >
                <Text style={cardStyles.primaryButtonText}>Open artifact →</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={cardStyles.ghostButton}
                onPress={() => {
                  setLightboxMediaFailed(false);
                  setLightboxItem(null);
                }}
              >
                <Text style={cardStyles.ghostButtonText}>Close</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    );
  };

  if (card.kind === 'media') {
    return (
      <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>MEDIA</Text>
          </View>
          <View style={cardStyles.pillMuted}>
            <Text style={cardStyles.pillMutedText}>
              {card.items.length} {card.items.length === 1 ? 'ITEM' : 'ITEMS'}
            </Text>
          </View>
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}
        {renderMediaStrip(card.items)}
        {renderLinks(card.links)}
        <View style={cardStyles.actionsRow}>
          {card.openTarget ? (
            <Pressable
              testID={`companion-interactive-media-open-${cardKey}`}
              accessibilityRole="link"
              style={cardStyles.primaryButton}
              onPress={() => onNavigate?.(card.openTarget!)}
            >
              <Text style={cardStyles.primaryButtonText}>Open evidence →</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            style={cardStyles.ghostButton}
            onPress={handleDismiss}
          >
            <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
        {renderMediaModal()}
      </View>
    );
  }

  if (card.kind === 'diff') {
    const statusLetter = (status?: InteractiveDiffFile['status']) => {
      switch (status) {
        case 'added':
          return 'A';
        case 'deleted':
          return 'D';
        case 'renamed':
          return 'R';
        case 'modified':
        default:
          return 'M';
      }
    };
    return (
      <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>DIFF</Text>
          </View>
          <View
            style={cardStyles.diffStatPill}
            testID={`companion-interactive-diff-summary-${cardKey}`}
          >
            <Text style={cardStyles.mutedText}>{card.summary.filesChanged} files</Text>
            <Text style={cardStyles.statAdd}>+{card.summary.additions}</Text>
            <Text style={cardStyles.statDel}>-{card.summary.deletions}</Text>
          </View>
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}

        <View style={cardStyles.diffList}>
          {card.files.map((file, idx) => {
            const hasSnippet = Boolean(file.snippet);
            const expanded = hasSnippet && expandedDiffPaths.has(file.path);
            return (
              <View
                key={`${file.path}:${idx}`}
                style={cardStyles.diffFileCard}
                testID={`companion-interactive-diff-file-${cardKey}-${idx}`}
              >
                <Pressable
                  disabled={!hasSnippet}
                  accessibilityRole={hasSnippet ? 'button' : 'text'}
                  accessibilityState={hasSnippet ? { expanded } : undefined}
                  style={cardStyles.diffFileRow}
                  onPress={() => {
                    if (!hasSnippet) return;
                    setExpandedDiffPaths((current) => {
                      const next = new Set(current);
                      if (next.has(file.path)) next.delete(file.path);
                      else next.add(file.path);
                      return next;
                    });
                  }}
                >
                  <View style={cardStyles.diffFileMain}>
                    <View
                      style={[
                        cardStyles.diffStatusBadge,
                        file.status === 'added' && cardStyles.diffStatusAdded,
                        file.status === 'deleted' && cardStyles.diffStatusDeleted,
                      ]}
                    >
                      <Text style={cardStyles.diffStatusText}>{statusLetter(file.status)}</Text>
                    </View>
                    <Text numberOfLines={1} ellipsizeMode="middle" style={cardStyles.diffPathText}>
                      {file.path}
                    </Text>
                  </View>
                  <View style={cardStyles.diffCounts}>
                    <Text style={cardStyles.statAdd}>+{file.additions}</Text>
                    <Text style={cardStyles.statDel}>-{file.deletions}</Text>
                    {hasSnippet ? (
                      <Text style={cardStyles.mutedText}>{expanded ? '▾' : '▸'}</Text>
                    ) : null}
                  </View>
                </Pressable>
                {expanded && file.snippet ? (
                  <ScrollView
                    horizontal
                    style={cardStyles.diffSnippetWrap}
                    testID={`companion-interactive-diff-snippet-${cardKey}-${idx}`}
                  >
                    <View>
                      {file.snippet.split('\n').map((line, lineIdx) => (
                        <Text
                          key={`${lineIdx}:${line.slice(0, 12)}`}
                          style={[
                            cardStyles.diffSnippetLine,
                            line.startsWith('@@')
                              ? cardStyles.diffLineHunk
                              : line.startsWith('+')
                                ? cardStyles.diffLineAdd
                                : line.startsWith('-')
                                  ? cardStyles.diffLineDel
                                  : cardStyles.diffLineCtx,
                          ]}
                        >
                          {line}
                        </Text>
                      ))}
                    </View>
                  </ScrollView>
                ) : null}
              </View>
            );
          })}
        </View>

        {renderLinks(card.links)}
        <View style={cardStyles.actionsRow}>
          {card.openTarget ? (
            <Pressable
              testID={`companion-interactive-diff-open-${cardKey}`}
              accessibilityRole="link"
              style={cardStyles.primaryButton}
              onPress={() => onNavigate?.(card.openTarget!)}
            >
              <Text style={cardStyles.primaryButtonText}>Open full diff →</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            style={cardStyles.ghostButton}
            onPress={handleDismiss}
          >
            <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (card.kind === 'review-gate') {
    const baseOpenTarget: InteractiveCardTarget = card.openTarget ?? {
      view: 'run',
      runId: card.runId,
      tab: 'evidence',
    };
    const openTarget: InteractiveCardTarget =
      baseOpenTarget.view === 'run' && baseOpenTarget.runId === card.runId
        ? {
            ...baseOpenTarget,
            ...(card.decisionId && !baseOpenTarget.decisionId
              ? { decisionId: card.decisionId }
              : {}),
            ...(card.bundleDigest && !baseOpenTarget.bundleDigest
              ? { bundleDigest: card.bundleDigest }
              : {}),
          }
        : baseOpenTarget;
    const verdictStyle = (verdict: InteractiveReviewClaimVerdict) => {
      switch (verdict) {
        case 'proven':
          return { box: cardStyles.pillOk, text: cardStyles.pillOkText, icon: '✓' };
        case 'awaiting-review':
          return { box: cardStyles.pillWarn, text: cardStyles.pillWarnText, icon: '◌' };
        case 'failed':
          return { box: cardStyles.pillFail, text: cardStyles.pillFailText, icon: '✕' };
        case 'unverified':
          return { box: cardStyles.pillMuted, text: cardStyles.pillMutedText, icon: '•' };
      }
    };
    return (
      <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>REVIEW GATE</Text>
          </View>
          <View style={cardStyles.pillMuted}>
            <Text style={cardStyles.pillMutedText}>{card.runId}</Text>
          </View>
          {card.ticket ? (
            <View style={cardStyles.pillMuted}>
              <Text style={cardStyles.pillMutedText}>{card.ticket}</Text>
            </View>
          ) : null}
          {card.costLabel ? (
            <View
              style={cardStyles.pillMuted}
              testID={`companion-interactive-gate-cost-${cardKey}`}
            >
              <Text style={cardStyles.pillMutedText}>{card.costLabel}</Text>
            </View>
          ) : null}
          {card.statusBadge ? (
            <View
              style={cardStyles.pillWarn}
              testID={`companion-interactive-gate-status-${cardKey}`}
            >
              <Text style={cardStyles.pillWarnText}>{card.statusBadge}</Text>
            </View>
          ) : null}
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}

        {card.claims?.length ? (
          <View style={cardStyles.chipRow} testID={`companion-interactive-gate-claims-${cardKey}`}>
            {card.claims.map((claim) => {
              const vs = verdictStyle(claim.verdict);
              return (
                <View key={claim.id} style={vs.box}>
                  <Text style={vs.text}>
                    {vs.icon} {claim.label}
                  </Text>
                </View>
              );
            })}
          </View>
        ) : null}

        {card.media?.length
          ? renderMediaStrip(card.media, {
              bundleDigest: card.bundleDigest,
              decisionId: card.decisionId,
            })
          : null}

        <TextInput
          testID={`companion-interactive-gate-note-${cardKey}`}
          accessibilityLabel="Optional review gate note"
          placeholder="Optional note for Co-Pilot…"
          placeholderTextColor={colors.textMuted}
          editable={!locked}
          style={[cardStyles.input, locked && cardStyles.disabled]}
          value={gateNote}
          onChangeText={(value) => {
            setGateNote(value);
            setError('');
          }}
        />

        {renderLinks(card.links)}
        {error ? <Text style={cardStyles.errorText}>{error}</Text> : null}

        <View style={cardStyles.stackedActions}>
          {card.actions.map((action) => {
            const btnStyle =
              action.tone === 'primary'
                ? cardStyles.primaryButton
                : action.tone === 'danger'
                  ? cardStyles.dangerButton
                  : cardStyles.secondaryButton;
            const txtStyle =
              action.tone === 'primary'
                ? cardStyles.primaryButtonText
                : action.tone === 'danger'
                  ? cardStyles.dangerButtonText
                  : cardStyles.secondaryButtonText;
            return (
              <Pressable
                key={action.id}
                testID={`companion-interactive-gate-action-${cardKey}-${action.id}`}
                accessibilityRole="button"
                disabled={locked}
                style={[btnStyle, cardStyles.fullWidthButton, locked && cardStyles.disabled]}
                onPress={() => {
                  const note = gateNote.trim();
                  const replyText = formatReviewGateCardReply(card, {
                    actionId: action.id,
                    actionLabel: action.label,
                    ...(note ? { note } : {}),
                  });
                  const summary = note ? `${action.label} · ${note}` : action.label;
                  void emitReply(replyText, summary);
                }}
              >
                <Text style={txtStyle}>{submitting ? 'Sending…' : action.label}</Text>
              </Pressable>
            );
          })}
          <View style={cardStyles.actionsRow}>
            <Pressable
              testID={`companion-interactive-gate-open-${cardKey}`}
              accessibilityRole="link"
              style={cardStyles.ghostButton}
              onPress={() => onNavigate?.(openTarget)}
            >
              <Text style={cardStyles.linkLabel}>Open evidence →</Text>
            </Pressable>
            <Pressable
              testID={`companion-interactive-dismiss-${cardKey}`}
              accessibilityRole="button"
              disabled={submitting}
              style={[cardStyles.ghostButton, submitting && cardStyles.disabled]}
              onPress={handleDismiss}
            >
              <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
            </Pressable>
          </View>
        </View>
        {renderMediaModal()}
      </View>
    );
  }

  if (card.kind === 'confirm') {
    const severity = card.severity ?? 'info';
    const severityBorder =
      severity === 'destructive'
        ? cardStyles.confirmBorderDestructive
        : severity === 'warning'
          ? cardStyles.confirmBorderWarning
          : cardStyles.confirmBorderInfo;
    const severityPill =
      severity === 'destructive'
        ? { box: cardStyles.pillFail, text: cardStyles.pillFailText }
        : severity === 'warning'
          ? { box: cardStyles.pillWarn, text: cardStyles.pillWarnText }
          : { box: cardStyles.pillAccent, text: cardStyles.pillAccentText };
    const { confirmText: confirmLabel, cancelText: cancelLabel } = resolveConfirmCardLabels(card);
    return (
      <View
        style={[cardStyles.container, severityBorder]}
        testID={`companion-interactive-card-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>CONFIRM</Text>
          </View>
          <View
            style={severityPill.box}
            testID={`companion-interactive-confirm-severity-${cardKey}`}
          >
            <Text style={severityPill.text}>{severity.toUpperCase()}</Text>
          </View>
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}

        {card.steps?.length ? (
          <View
            style={cardStyles.stepList}
            testID={`companion-interactive-confirm-steps-${cardKey}`}
          >
            {card.steps.map((step, idx) => (
              <View key={`${idx}:${step.slice(0, 16)}`} style={cardStyles.stepRow}>
                <View style={cardStyles.stepNum}>
                  <Text style={cardStyles.stepNumText}>{idx + 1}</Text>
                </View>
                <Text style={cardStyles.stepText}>{step}</Text>
              </View>
            ))}
          </View>
        ) : null}

        {card.allowEdit ? (
          <TextInput
            testID={`companion-interactive-confirm-note-${cardKey}`}
            accessibilityLabel="Optional note or modification"
            placeholder="Optional note or modification…"
            placeholderTextColor={colors.textMuted}
            editable={!locked}
            style={[cardStyles.input, locked && cardStyles.disabled]}
            value={confirmNote}
            onChangeText={(value) => {
              setConfirmNote(value);
              setError('');
            }}
          />
        ) : null}

        {renderLinks(card.links)}
        {error ? <Text style={cardStyles.errorText}>{error}</Text> : null}

        <View style={cardStyles.actionsRow}>
          <Pressable
            testID={`companion-interactive-confirm-accept-${cardKey}`}
            accessibilityRole="button"
            disabled={locked}
            style={[
              severity === 'destructive' ? cardStyles.dangerButton : cardStyles.primaryButton,
              locked && cardStyles.disabled,
            ]}
            onPress={() => {
              const note = confirmNote.trim();
              const replyText = formatConfirmCardReply(card, {
                decision: 'confirm',
                ...(note ? { note } : {}),
              });
              const summary = note ? `${confirmLabel} · ${note}` : confirmLabel;
              void emitReply(replyText, summary);
            }}
          >
            <Text
              style={
                severity === 'destructive'
                  ? cardStyles.dangerButtonText
                  : cardStyles.primaryButtonText
              }
            >
              {submitting ? 'Sending…' : confirmLabel}
            </Text>
          </Pressable>
          <Pressable
            testID={`companion-interactive-confirm-cancel-${cardKey}`}
            accessibilityRole="button"
            disabled={locked}
            style={[cardStyles.secondaryButton, locked && cardStyles.disabled]}
            onPress={() => {
              const note = confirmNote.trim();
              const replyText = formatConfirmCardReply(card, {
                decision: 'cancel',
                ...(note ? { note } : {}),
              });
              const summary = note ? `${cancelLabel} · ${note}` : cancelLabel;
              void emitReply(replyText, summary);
            }}
          >
            <Text style={cardStyles.secondaryButtonText}>{cancelLabel}</Text>
          </Pressable>
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            disabled={submitting}
            style={[cardStyles.ghostButton, submitting && cardStyles.disabled]}
            onPress={handleDismiss}
          >
            <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (card.kind === 'navigate') {
    return (
      <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>NAVIGATE</Text>
          </View>
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}
        {renderLinks(card.links)}
        <View style={cardStyles.actionsRow}>
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            style={cardStyles.ghostButton}
            onPress={handleDismiss}
          >
            <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (card.kind === 'choice') {
    const resolvedAnswers = (q: InteractiveChoiceQuestion): string[] => {
      const custom = (customInputs.get(q.id) ?? '').trim();
      const picked = selectedOptions.get(q.id) ?? [];
      if (q.multiSelect) {
        const merged = [...picked];
        if (custom && !merged.includes(custom)) merged.push(custom);
        return merged;
      }
      return custom ? [custom] : picked;
    };
    const allAnswered = card.questions.every((q) => resolvedAnswers(q).length > 0);
    return (
      <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>CHOICE</Text>
          </View>
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}

        {card.questions.map((question, qIndex) => {
          const picked = selectedOptions.get(question.id) ?? [];
          return (
            <View key={question.id} style={cardStyles.questionBlock}>
              <Text style={cardStyles.questionPrompt}>{question.prompt}</Text>
              {question.options.map((option) => {
                const selected = picked.includes(option.label);
                return (
                  <Pressable
                    key={option.label}
                    testID={`companion-interactive-option-${cardKey}-${qIndex}-${option.label}`}
                    disabled={locked}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled: locked }}
                    style={[
                      cardStyles.optionCard,
                      selected && cardStyles.optionCardSelected,
                      locked && cardStyles.disabled,
                    ]}
                    onPress={() => {
                      setSelectedOptions((current) => {
                        const next = new Map(current);
                        const prev = next.get(question.id) ?? [];
                        next.set(
                          question.id,
                          question.multiSelect
                            ? selected
                              ? prev.filter((value) => value !== option.label)
                              : [...prev, option.label]
                            : [option.label],
                        );
                        return next;
                      });
                      if (!question.multiSelect && customInputs.get(question.id)) {
                        setCustomInputs((current) => {
                          const next = new Map(current);
                          next.delete(question.id);
                          return next;
                        });
                      }
                      setError('');
                    }}
                  >
                    <View style={cardStyles.optionTopRow}>
                      <Text style={cardStyles.optionLabel}>{option.label}</Text>
                      {option.recommended ? (
                        <View style={cardStyles.pillOk}>
                          <Text style={cardStyles.pillOkText}>Recommended</Text>
                        </View>
                      ) : null}
                      {option.badge ? (
                        <View style={cardStyles.pillMuted}>
                          <Text style={cardStyles.pillMutedText}>{option.badge}</Text>
                        </View>
                      ) : null}
                    </View>
                    {option.description ? (
                      <Text style={cardStyles.optionDesc}>{option.description}</Text>
                    ) : null}
                  </Pressable>
                );
              })}
              {question.allowCustom !== false ? (
                <TextInput
                  testID={`companion-interactive-custom-${cardKey}-${qIndex}`}
                  accessibilityLabel={`Custom answer: ${question.prompt}`}
                  placeholder="Or type a custom answer…"
                  placeholderTextColor={colors.textMuted}
                  editable={!locked}
                  style={[cardStyles.input, locked && cardStyles.disabled]}
                  value={customInputs.get(question.id) ?? ''}
                  onChangeText={(value) => {
                    setCustomInputs((current) => {
                      const next = new Map(current);
                      next.set(question.id, value);
                      return next;
                    });
                    if (!question.multiSelect && value.trim()) {
                      setSelectedOptions((current) => {
                        const next = new Map(current);
                        next.delete(question.id);
                        return next;
                      });
                    }
                    setError('');
                  }}
                />
              ) : null}
            </View>
          );
        })}

        {renderLinks(card.links)}

        {error ? <Text style={cardStyles.errorText}>{error}</Text> : null}

        <View style={cardStyles.actionsRow}>
          <Pressable
            testID={`companion-interactive-submit-${cardKey}`}
            accessibilityRole="button"
            disabled={locked || !allAnswered}
            style={[cardStyles.primaryButton, (locked || !allAnswered) && cardStyles.disabled]}
            onPress={() => {
              const answers = new Map(
                card.questions.map((question) => [question.id, resolvedAnswers(question)] as const),
              );
              void emitReply(
                formatChoiceCardReply(card, answers),
                summarizeChoiceAnswers(card, answers),
              );
            }}
          >
            <Text style={cardStyles.primaryButtonText}>
              {submitting ? 'Sending…' : (card.submitLabel ?? 'Send selection')}
            </Text>
          </Pressable>
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            disabled={submitting}
            style={[cardStyles.ghostButton, submitting && cardStyles.disabled]}
            onPress={handleDismiss}
          >
            <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (card.kind === 'visual') {
    return null;
  }

  // Dispatch card
  const currentSelection = (): InteractiveDispatchSelection => {
    const selection = dispatchPicker?.selection;
    const runner = selection?.runner;
    const model =
      selection?.model ??
      (runner && dispatchPicker
        ? defaultModelForRunner(runner, dispatchPicker.catalog)
        : undefined) ??
      undefined;
    const effort = selection?.effort ?? undefined;
    return {
      ...(project.trim() ? { project: project.trim() } : {}),
      ...(task.trim() ? { task: task.trim() } : {}),
      ...(flow.trim() ? { flow: flow.trim() } : {}),
      ...(machine.trim() ? { machine: machine.trim() } : {}),
      ...(slot.trim() ? { slot: slot.trim() } : {}),
      ...(runner ? { runner } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  };

  return (
    <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
      <View style={cardStyles.headerRow}>
        <View style={cardStyles.pillAccent}>
          <Text style={cardStyles.pillAccentText}>DISPATCH</Text>
        </View>
      </View>
      <Text style={cardStyles.title}>{card.title}</Text>
      {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}

      <View style={cardStyles.field}>
        <Text style={cardStyles.fieldLabel}>Project</Text>
        <TextInput
          testID={`companion-interactive-project-${cardKey}`}
          placeholder="e.g. farmslot-farm"
          placeholderTextColor={colors.textMuted}
          editable={!locked}
          autoCapitalize="none"
          autoCorrect={false}
          style={[cardStyles.input, locked && cardStyles.disabled]}
          value={project}
          onChangeText={(value) => {
            setProject(value);
            setError('');
          }}
        />
      </View>

      <View style={cardStyles.field}>
        <Text style={cardStyles.fieldLabel}>Task / Ticket / PR</Text>
        <TextInput
          testID={`companion-interactive-task-${cardKey}`}
          placeholder="Ticket ID, PR #123, or task summary"
          placeholderTextColor={colors.textMuted}
          editable={!locked}
          style={[cardStyles.input, locked && cardStyles.disabled]}
          value={task}
          onChangeText={(value) => {
            setTask(value);
            setError('');
          }}
        />
      </View>

      <View style={cardStyles.field}>
        <Text style={cardStyles.fieldLabel}>Flow</Text>
        <View style={cardStyles.chipRow}>
          {FLOW_TYPES.map((flowOption) => {
            const selected = flow === flowOption;
            return (
              <Pressable
                key={flowOption}
                testID={`companion-interactive-flow-${cardKey}-${flowOption}`}
                disabled={locked}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: locked }}
                style={[
                  cardStyles.chip,
                  selected && cardStyles.chipSelected,
                  locked && cardStyles.disabled,
                ]}
                onPress={() => {
                  setFlow(selected ? '' : flowOption);
                  setError('');
                }}
              >
                <Text style={[cardStyles.chipText, selected && cardStyles.chipTextSelected]}>
                  {flowOption}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={cardStyles.targetRow}>
        <View style={cardStyles.targetField}>
          <Text style={cardStyles.fieldLabel}>Machine</Text>
          <TextInput
            testID={`companion-interactive-machine-${cardKey}`}
            placeholder="Any"
            placeholderTextColor={colors.textMuted}
            editable={!locked}
            autoCapitalize="none"
            autoCorrect={false}
            style={[cardStyles.input, locked && cardStyles.disabled]}
            value={machine}
            onChangeText={(value) => {
              setMachine(value);
              setError('');
            }}
          />
        </View>
        <View style={cardStyles.targetField}>
          <Text style={cardStyles.fieldLabel}>Slot</Text>
          <TextInput
            testID={`companion-interactive-slot-${cardKey}`}
            placeholder="Auto"
            placeholderTextColor={colors.textMuted}
            editable={!locked}
            autoCapitalize="none"
            autoCorrect={false}
            style={[cardStyles.input, locked && cardStyles.disabled]}
            value={slot}
            onChangeText={(value) => {
              setSlot(value);
              setError('');
            }}
          />
        </View>
      </View>

      {dispatchPicker ? (
        <View style={cardStyles.pickerContainer}>
          <ReviewDispatchPicker
            model={dispatchPicker}
            review={false}
            disabled={locked}
            discover={discoverModels}
            testID={`companion-interactive-dispatch-picker-${cardKey}`}
            onChange={() => setPickerTick((tick) => tick + 1)}
          />
        </View>
      ) : null}

      {renderLinks(card.links)}

      {error ? <Text style={cardStyles.errorText}>{error}</Text> : null}

      <View style={cardStyles.actionsRow}>
        <Pressable
          testID={`companion-interactive-confirm-${cardKey}`}
          accessibilityRole="button"
          disabled={locked}
          style={[cardStyles.primaryButton, locked && cardStyles.disabled]}
          onPress={() => {
            const selection = currentSelection();
            void emitReply(
              formatDispatchCardReply(card, selection),
              summarizeDispatchSelection(selection),
            );
          }}
        >
          <Text style={cardStyles.primaryButtonText}>
            {submitting ? 'Sending…' : (card.submitLabel ?? 'Confirm in chat')}
          </Text>
        </Pressable>
        <Pressable
          testID={`companion-interactive-dismiss-${cardKey}`}
          accessibilityRole="button"
          disabled={submitting}
          style={[cardStyles.ghostButton, submitting && cardStyles.disabled]}
          onPress={handleDismiss}
        >
          <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
        </Pressable>
      </View>
    </View>
  );
}

const cardStyles = StyleSheet.create({
  container: {
    marginVertical: spacing.xs,
    padding: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgSurface,
    gap: spacing.sm,
  },
  compactSubmitted: {
    borderColor: colors.accent,
    backgroundColor: colors.bgCard,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  compactQueued: {
    borderColor: colors.statusWarn,
    backgroundColor: colors.bgCard,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  compactMuted: {
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgSurface,
    opacity: 0.78,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  pillAccent: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  pillAccentText: {
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
  },
  pillOk: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    borderWidth: 1,
    borderColor: colors.statusOk,
  },
  pillOkText: {
    color: colors.statusOk,
    fontSize: 10,
    fontWeight: '700',
  },
  pillWarn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    borderWidth: 1,
    borderColor: colors.statusWarn,
  },
  pillWarnText: {
    color: colors.statusWarn,
    fontSize: 10,
    fontWeight: '700',
  },
  pillMuted: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
  },
  pillMutedText: {
    color: colors.textMuted,
    fontSize: 10,
    fontWeight: '700',
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  compactTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    flexShrink: 1,
  },
  detail: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 19,
  },
  summaryText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  mutedText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  questionBlock: {
    gap: spacing.xs + 2,
    paddingTop: spacing.xs,
  },
  questionPrompt: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  optionCard: {
    padding: spacing.sm + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    gap: 4,
    minHeight: 44,
    justifyContent: 'center',
  },
  optionCardSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.bgCardHover,
  },
  optionTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  optionLabel: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  optionDesc: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  field: {
    gap: 4,
  },
  fieldLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  input: {
    color: colors.textPrimary,
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 3,
    fontSize: fonts.sizeSm,
    minHeight: 40,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  chip: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    minHeight: 34,
    justifyContent: 'center',
  },
  chipSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.bgCardHover,
  },
  chipText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  chipTextSelected: {
    color: colors.accent,
    fontWeight: '700',
  },
  targetRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  targetField: {
    flex: 1,
    gap: 4,
  },
  pickerContainer: {
    padding: spacing.xs,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgBase,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
    paddingTop: spacing.xs,
  },
  primaryButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm,
    minHeight: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryButtonText: {
    color: colors.bgBase,
    fontWeight: '700',
    fontSize: fonts.sizeSm,
  },
  ghostButton: {
    backgroundColor: 'transparent',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  ghostButtonText: {
    color: colors.textSecondary,
    fontWeight: '600',
    fontSize: fonts.sizeSm,
  },
  errorText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
  },
  disabled: {
    opacity: 0.48,
  },
  linkList: {
    gap: spacing.xs + 2,
  },
  linkCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    padding: spacing.sm + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    minHeight: 44,
  },
  linkBody: {
    flex: 1,
    gap: 2,
  },
  linkLabel: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  linkArrow: {
    color: colors.textMuted,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  pillFail: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    borderWidth: 1,
    borderColor: colors.statusFail,
  },
  pillFailText: {
    color: colors.statusFail,
    fontSize: 10,
    fontWeight: '700',
  },
  confirmBorderInfo: {
    borderLeftWidth: 3,
    borderLeftColor: colors.accent,
  },
  confirmBorderWarning: {
    borderLeftWidth: 3,
    borderLeftColor: colors.statusWarn,
  },
  confirmBorderDestructive: {
    borderLeftWidth: 3,
    borderLeftColor: colors.statusFail,
  },
  secondaryButton: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 42,
    justifyContent: 'center',
    alignItems: 'center',
  },
  secondaryButtonText: {
    color: colors.textPrimary,
    fontWeight: '600',
    fontSize: fonts.sizeSm,
  },
  dangerButton: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.statusFail,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm,
    minHeight: 42,
    justifyContent: 'center',
    alignItems: 'center',
  },
  dangerButtonText: {
    color: colors.statusFail,
    fontWeight: '700',
    fontSize: fonts.sizeSm,
  },
  stackedActions: {
    gap: spacing.xs + 2,
    paddingTop: spacing.xs,
  },
  fullWidthButton: {
    width: '100%',
    minHeight: 44,
  },
  mediaStrip: {
    gap: spacing.sm,
    paddingVertical: 2,
  },
  mediaTile: {
    width: 168,
    padding: spacing.xs + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    gap: 4,
  },
  mediaThumbWrap: {
    width: '100%',
    height: 100,
    borderRadius: radii.sm,
    overflow: 'hidden',
    backgroundColor: colors.bgBase,
    position: 'relative',
  },
  mediaThumb: {
    width: '100%',
    height: '100%',
  },
  mediaPlaceholder: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  mediaPlaceholderText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  mediaKindBadge: {
    position: 'absolute',
    top: 6,
    right: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: 'rgba(10, 10, 18, 0.8)',
  },
  mediaKindBadgeText: {
    color: colors.textPrimary,
    fontSize: 9,
    fontWeight: '700',
  },
  mediaLabel: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(6, 6, 12, 0.85)',
    justifyContent: 'center',
    padding: spacing.md,
  },
  modalDialog: {
    backgroundColor: colors.bgSurface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    padding: spacing.md,
    gap: spacing.sm,
  },
  modalImage: {
    width: '100%',
    height: 300,
    borderRadius: radii.md,
    backgroundColor: colors.bgBase,
  },
  diffStatPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
  },
  statAdd: {
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  statDel: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  diffList: {
    gap: spacing.xs + 2,
  },
  diffFileCard: {
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    overflow: 'hidden',
  },
  diffFileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.sm,
    minHeight: 44,
  },
  diffFileMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    flex: 1,
  },
  diffStatusBadge: {
    width: 20,
    height: 20,
    borderRadius: 4,
    backgroundColor: colors.bgCardHover,
    justifyContent: 'center',
    alignItems: 'center',
  },
  diffStatusAdded: {
    borderWidth: 1,
    borderColor: colors.statusOk,
  },
  diffStatusDeleted: {
    borderWidth: 1,
    borderColor: colors.statusFail,
  },
  diffStatusText: {
    color: colors.textPrimary,
    fontSize: 10,
    fontWeight: '700',
  },
  diffPathText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
    flex: 1,
  },
  diffCounts: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  diffSnippetWrap: {
    borderTopWidth: 1,
    borderTopColor: colors.bgCardHover,
    backgroundColor: colors.bgBase,
    padding: spacing.sm,
  },
  diffSnippetLine: {
    fontSize: 11,
    lineHeight: 16,
  },
  diffLineAdd: {
    color: colors.statusOk,
  },
  diffLineDel: {
    color: colors.statusFail,
  },
  diffLineHunk: {
    color: colors.accent,
  },
  diffLineCtx: {
    color: colors.textSecondary,
  },
  stepList: {
    gap: spacing.xs + 2,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    padding: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
  },
  stepNum: {
    width: 20,
    height: 20,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepNumText: {
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
  },
  stepText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    flex: 1,
    lineHeight: 19,
  },
  mediaHidden: {
    opacity: 0,
  },
  mediaUnavailableOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xs,
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
  },
  mediaUnavailableText: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
    textAlign: 'center',
  },
  modalImageWrap: {
    width: '100%',
    height: 300,
    borderRadius: radii.md,
    overflow: 'hidden',
    backgroundColor: colors.bgBase,
    position: 'relative',
  },
  lightboxError: {
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.statusWarn,
    backgroundColor: 'rgba(245, 158, 11, 0.1)',
    alignItems: 'center',
  },
  lightboxErrorOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.statusWarn,
    backgroundColor: 'rgba(245, 158, 11, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
