import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import {
  buildVisualCardSrcDoc,
  clampVisualCardHeight,
  formatVisualAnnotationsPrompt,
  type InteractiveCardLink,
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveVisualCard,
  parseVisualBridgeMessage,
  resolveCompanionCardTarget,
  summarizeVisualAnnotations,
  VISUAL_CARD_DEFAULT_HEIGHT,
  type VisualCardAnnotation,
  type VisualCardPin,
} from '@farmslot/protocol';

import { VoiceTextInput } from '../../../components/VoiceTextInput';
import {
  type PendingVisualSelection,
  type TrackedVisualAnnotation,
  useCardDraft,
} from '../card-drafts';

import { visualCardStyles as styles } from './NativeVisualCard.styles';

export interface NativeVisualCardProps {
  card: InteractiveVisualCard;
  cardKey: string;
  disabled?: boolean;
  submitting?: boolean;
  error?: string;
  receipt?: InteractiveCardReceipt;
  onSendAnnotations?: (replyText: string, summary: string) => Promise<boolean> | boolean;
  onDismiss?: () => void;
  onNavigate?: (target: InteractiveCardTarget) => void;
}

/** Strictly allow only the initial inline `about:blank` document (and in-document anchors). */
export function isAllowedVisualWebViewUrl(url: string): boolean {
  const [base] = url.split('#');
  return base === 'about:blank';
}

/** Build the safe bridge-sync script injected into iOS/Android WebViews on state/load updates. */
export function buildVisualBridgeSyncScript(
  annotateEnabled: boolean,
  pins: readonly VisualCardPin[],
): string {
  const safePins = JSON.stringify(pins).replace(/</g, '\\u003c');
  return `window.__fsVisualBridge && (window.__fsVisualBridge.setAnnotate(${annotateEnabled ? 'true' : 'false'}), window.__fsVisualBridge.syncPins(${safePins})); true;`;
}

const NO_ANNOTATIONS: readonly TrackedVisualAnnotation[] = [];

export function NativeVisualCard({
  card,
  cardKey,
  disabled = false,
  submitting = false,
  error = '',
  receipt,
  onSendAnnotations,
  onDismiss,
  onNavigate,
}: NativeVisualCardProps) {
  const effectiveCardId = card.id || cardKey || 'visual-card';
  const cardIdentity = `${cardKey}::${JSON.stringify(card)}`;
  const seededIdentityRef = useRef(cardIdentity);

  const [frameHeight, setFrameHeight] = useState(() =>
    clampVisualCardHeight(card.height ?? VISUAL_CARD_DEFAULT_HEIGHT),
  );
  const [expanded, setExpanded] = useState(false);
  const { draft, readDraft, updateDraft } = useCardDraft(cardIdentity);
  const { annotateMode = false, pendingSelection = null, pendingNote = '' } = draft;
  const annotations = draft.annotations ?? NO_ANNOTATIONS;

  const inlineWebViewRef = useRef<WebView<object>>(null);
  const modalWebViewRef = useRef<WebView<object>>(null);

  useEffect(() => {
    if (seededIdentityRef.current === cardIdentity) return;
    seededIdentityRef.current = cardIdentity;
    setFrameHeight(clampVisualCardHeight(card.height ?? VISUAL_CARD_DEFAULT_HEIGHT));
    setExpanded(false);
  }, [cardIdentity, card.height]);

  const srcDoc = useMemo(
    () =>
      buildVisualCardSrcDoc({
        html: card.html,
        theme: 'dark',
        cardId: effectiveCardId,
        annotatable: card.annotatable,
      }),
    [card.html, card.annotatable, effectiveCardId],
  );

  const currentPins = (
    list: readonly VisualCardAnnotation[],
    pending: PendingVisualSelection | null,
  ): VisualCardPin[] => {
    const pins: VisualCardPin[] = list.map((item, idx) => ({
      selector: item.selector,
      index: idx + 1,
    }));
    if (pending) {
      pins.push({ selector: pending.selector, index: pins.length + 1 });
    }
    return pins;
  };

  const syncWebViews = (
    nextAnnotate: boolean,
    list: readonly VisualCardAnnotation[],
    pending: PendingVisualSelection | null,
  ) => {
    const script = buildVisualBridgeSyncScript(nextAnnotate, currentPins(list, pending));
    inlineWebViewRef.current?.injectJavaScript(script);
    modalWebViewRef.current?.injectJavaScript(script);
  };

  const handleToggleAnnotate = () => {
    if (!card.annotatable) return;
    const next = !annotateMode;
    const nextPending = next ? pendingSelection : null;
    updateDraft({
      annotateMode: next,
      pendingSelection: nextPending,
      pendingNote: next ? pendingNote : '',
    });
    syncWebViews(next, annotations, nextPending);
  };

  const handleWebViewMessage = (event: WebViewMessageEvent, fromInline: boolean) => {
    const msg = parseVisualBridgeMessage(event.nativeEvent.data);
    if (!msg || msg.cardId !== effectiveCardId) return;
    if (msg.type === 'farmslot-visual:height') {
      if (fromInline) {
        setFrameHeight(clampVisualCardHeight(msg.height));
      }
      return;
    }
    if (msg.type === 'farmslot-visual:select') {
      if (!card.annotatable || !annotateMode) return;
      const nextPending: PendingVisualSelection = {
        selector: msg.selector,
        tagName: msg.tagName,
        textSnippet: msg.textSnippet,
      };
      updateDraft({ pendingSelection: nextPending, pendingNote: '' });
    }
  };

  const handlePinNote = () => {
    const note = pendingNote.trim();
    if (!pendingSelection || !note) return;
    const localId = (draft.lastAnnotationId ?? 0) + 1;
    const nextList: TrackedVisualAnnotation[] = [
      ...annotations,
      {
        localId,
        selector: pendingSelection.selector,
        tagName: pendingSelection.tagName,
        ...(pendingSelection.textSnippet ? { textSnippet: pendingSelection.textSnippet } : {}),
        note,
      },
    ];
    updateDraft({
      annotations: nextList,
      lastAnnotationId: localId,
      pendingSelection: null,
      pendingNote: '',
    });
    syncWebViews(annotateMode, nextList, null);
  };

  const handleRemoveAnnotation = (index: number) => {
    const nextList = annotations.filter((_, idx) => idx !== index);
    updateDraft({ annotations: nextList });
    syncWebViews(annotateMode, nextList, pendingSelection);
  };

  const handleClearAnnotations = () => {
    updateDraft({ annotations: [], pendingSelection: null, pendingNote: '' });
    syncWebViews(annotateMode, [], null);
  };

  const handleSendFeedback = async () => {
    if (disabled || submitting || receipt?.phase === 'queued' || annotations.length === 0) return;
    const snapshot = [...annotations];
    const sentIds = new Set(snapshot.map((entry) => entry.localId));
    const replyText = formatVisualAnnotationsPrompt({
      title: card.title,
      annotations: snapshot,
    });
    const summary = summarizeVisualAnnotations(snapshot);
    const ok = onSendAnnotations ? await onSendAnnotations(replyText, summary) : true;
    if (ok !== false) {
      const latest = readDraft();
      const remaining = (latest.annotations ?? []).filter((entry) => !sentIds.has(entry.localId));
      const pending = latest.pendingSelection ?? null;
      const hasUnsentWork = remaining.length > 0 || pending !== null;
      const nextAnnotate = hasUnsentWork && (latest.annotateMode ?? false);
      updateDraft({ annotations: remaining, annotateMode: nextAnnotate });
      if (seededIdentityRef.current !== cardIdentity) return;
      if (!hasUnsentWork) setExpanded(false);
      syncWebViews(nextAnnotate, remaining, pending);
    }
  };

  const renderAnnotationControls = (scope: 'inline' | 'modal') => {
    const sendBlocked = disabled || submitting || receipt?.phase === 'queued';
    return (
      <>
        {pendingSelection ? (
          <View style={styles.composer} testID={`companion-visual-composer-${scope}-${cardKey}`}>
            <View style={styles.selectorRow}>
              <View style={styles.pillAccent}>
                <Text style={styles.pillAccentText}>PIN #{annotations.length + 1}</Text>
              </View>
              <Text style={styles.selectorChip}>{pendingSelection.selector}</Text>
              {pendingSelection.textSnippet ? (
                <Text style={styles.snippetText} numberOfLines={1}>
                  &quot;{pendingSelection.textSnippet}&quot;
                </Text>
              ) : null}
            </View>
            <VoiceTextInput
              voiceField={`card:${cardKey}:pin:${pendingSelection.selector}`}
              testID={`companion-visual-note-input-${scope}-${cardKey}`}
              accessibilityLabel="Visual annotation note"
              placeholder="Describe what to change or clarify…"
              style={styles.input}
              value={pendingNote}
              onChangeText={(value) => updateDraft({ pendingNote: value })}
            />
            <View style={styles.actionsRow}>
              <Pressable
                testID={`companion-visual-pin-${scope}-${cardKey}`}
                accessibilityRole="button"
                disabled={!pendingNote.trim()}
                style={[styles.primaryButton, !pendingNote.trim() && styles.disabled]}
                onPress={handlePinNote}
              >
                <Text style={styles.primaryButtonText}>Pin note</Text>
              </Pressable>
              <Pressable
                testID={`companion-visual-cancel-pin-${scope}-${cardKey}`}
                accessibilityRole="button"
                style={styles.ghostButton}
                onPress={() => {
                  updateDraft({ pendingSelection: null, pendingNote: '' });
                  syncWebViews(annotateMode, annotations, null);
                }}
              >
                <Text style={styles.ghostButtonText}>Cancel</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {annotations.length > 0 ? (
          <View
            style={styles.annotationList}
            testID={`companion-visual-annotations-${scope}-${cardKey}`}
          >
            {annotations.map((entry, idx) => (
              <View
                key={`${entry.selector}:${idx}`}
                style={styles.annotationItem}
                testID={`companion-visual-annotation-${scope}-${cardKey}-${idx}`}
              >
                <View style={styles.annotationIndex}>
                  <Text style={styles.annotationIndexText}>{idx + 1}</Text>
                </View>
                <View style={styles.annotationBody}>
                  <Text style={styles.selectorChip}>{entry.selector}</Text>
                  <Text style={styles.annotationNote}>{entry.note}</Text>
                </View>
                <Pressable
                  testID={`companion-visual-remove-${scope}-${cardKey}-${idx}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove annotation ${idx + 1}`}
                  style={styles.removeButton}
                  onPress={() => handleRemoveAnnotation(idx)}
                >
                  <Text style={styles.removeButtonText}>×</Text>
                </Pressable>
              </View>
            ))}
            <View style={styles.actionsRow}>
              <Pressable
                testID={`companion-visual-send-${scope}-${cardKey}`}
                accessibilityRole="button"
                disabled={sendBlocked}
                style={[styles.primaryButton, sendBlocked && styles.disabled]}
                onPress={() => void handleSendFeedback()}
              >
                <Text style={styles.primaryButtonText}>
                  {submitting ? 'Sending…' : `Send feedback (${annotations.length})`}
                </Text>
              </Pressable>
              <Pressable
                testID={`companion-visual-clear-${scope}-${cardKey}`}
                accessibilityRole="button"
                disabled={submitting}
                style={[styles.ghostButton, submitting && styles.disabled]}
                onPress={handleClearAnnotations}
              >
                <Text style={styles.ghostButtonText}>Clear</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </>
    );
  };

  const renderLinks = (links?: readonly InteractiveCardLink[]) => {
    if (!links?.length) return null;
    return (
      <View style={styles.linkList} testID={`companion-interactive-links-${cardKey}`}>
        {links.map((link, index) => {
          const resolved = resolveCompanionCardTarget(link.target);
          return (
            <Pressable
              key={`${link.label}:${index}`}
              testID={`companion-interactive-link-${cardKey}-${index}`}
              accessibilityRole="link"
              accessibilityHint={resolved.pathname}
              style={styles.linkCard}
              onPress={() => onNavigate?.(link.target)}
            >
              <Text style={styles.linkLabel}>{link.label}</Text>
              <Text style={styles.snippetText}>→</Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  const summaryText = card.summary ?? card.detail;

  return (
    <View style={styles.container} testID={`companion-interactive-card-${cardKey}`}>
      <View style={styles.headerRow}>
        <View style={styles.pillAccent}>
          <Text style={styles.pillAccentText}>VISUAL</Text>
        </View>
        {receipt?.phase === 'submitted' ? (
          <View style={styles.pillOk} testID={`companion-visual-receipt-${cardKey}`}>
            <Text style={styles.pillOkText}>SENT · {receipt.summary}</Text>
          </View>
        ) : receipt?.phase === 'queued' ? (
          <View style={styles.pillWarn} testID={`companion-visual-receipt-${cardKey}`}>
            <Text style={styles.pillWarnText}>QUEUED · {receipt.summary}</Text>
          </View>
        ) : null}
        {annotateMode ? (
          <View style={styles.pillOk}>
            <Text style={styles.pillOkText}>ANNOTATE ON</Text>
          </View>
        ) : null}
      </View>

      <Text style={styles.title}>{card.title}</Text>
      {summaryText ? <Text style={styles.summary}>{summaryText}</Text> : null}

      <View style={styles.toolbarRow}>
        {card.annotatable ? (
          <Pressable
            testID={`companion-visual-annotate-${cardKey}`}
            accessibilityRole="button"
            accessibilityState={{ selected: annotateMode }}
            style={[styles.secondaryButton, annotateMode && styles.secondaryButtonActive]}
            onPress={handleToggleAnnotate}
          >
            <Text style={styles.secondaryButtonText}>
              {annotateMode ? 'Annotating' : 'Annotate'}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          testID={`companion-visual-expand-${cardKey}`}
          accessibilityRole="button"
          style={styles.secondaryButton}
          onPress={() => setExpanded(true)}
        >
          <Text style={styles.secondaryButtonText}>Expand</Text>
        </Pressable>
      </View>

      <View style={[styles.frameShell, annotateMode && styles.frameShellAnnotating]}>
        {annotateMode ? (
          <View style={styles.annotateBanner}>
            <Text style={styles.annotateBannerText}>
              Tap any element to pin feedback ({annotations.length} pinned)
            </Text>
          </View>
        ) : null}
        <WebView
          ref={inlineWebViewRef}
          testID={`companion-visual-webview-${cardKey}`}
          source={{ html: srcDoc }}
          // Route every URL through onShouldStartLoadWithRequest so none leaks to Linking.openURL.
          originWhitelist={['*']}
          javaScriptEnabled
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          setSupportMultipleWindows={false}
          nestedScrollEnabled
          onShouldStartLoadWithRequest={(req) => isAllowedVisualWebViewUrl(req.url)}
          onLoadEnd={() => syncWebViews(annotateMode, annotations, pendingSelection)}
          onMessage={(event) => handleWebViewMessage(event, true)}
          style={[styles.webView, { height: frameHeight }]}
        />
      </View>

      {!expanded ? renderAnnotationControls('inline') : null}
      {renderLinks(card.links)}
      {error && !expanded ? <Text style={styles.errorText}>{error}</Text> : null}

      {onDismiss ? (
        <View style={styles.actionsRow}>
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            disabled={submitting || receipt?.phase === 'queued'}
            style={[
              styles.ghostButton,
              (submitting || receipt?.phase === 'queued') && styles.disabled,
            ]}
            onPress={onDismiss}
          >
            <Text style={styles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
      ) : null}

      {expanded ? (
        <Modal
          visible
          animationType="slide"
          presentationStyle="fullScreen"
          onRequestClose={() => setExpanded(false)}
        >
          <View style={styles.modalRoot} testID={`companion-visual-modal-${cardKey}`}>
            <View style={styles.modalHeader}>
              <Text style={styles.title} numberOfLines={1}>
                {card.title}
              </Text>
              <View style={styles.toolbarRow}>
                {card.annotatable ? (
                  <Pressable
                    testID={`companion-visual-modal-annotate-${cardKey}`}
                    accessibilityRole="button"
                    style={[styles.secondaryButton, annotateMode && styles.secondaryButtonActive]}
                    onPress={handleToggleAnnotate}
                  >
                    <Text style={styles.secondaryButtonText}>
                      {annotateMode ? 'Annotating' : 'Annotate'}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  testID={`companion-visual-modal-close-${cardKey}`}
                  accessibilityRole="button"
                  style={styles.ghostButton}
                  onPress={() => setExpanded(false)}
                >
                  <Text style={styles.ghostButtonText}>Close</Text>
                </Pressable>
              </View>
            </View>
            <View style={[styles.modalWebViewWrap, annotateMode && styles.frameShellAnnotating]}>
              {annotateMode ? (
                <View style={styles.annotateBanner}>
                  <Text style={styles.annotateBannerText}>
                    Tap any element to pin feedback ({annotations.length} pinned)
                  </Text>
                </View>
              ) : null}
              <WebView
                ref={modalWebViewRef}
                testID={`companion-visual-modal-webview-${cardKey}`}
                source={{ html: srcDoc }}
                // Route every URL through onShouldStartLoadWithRequest so none leaks to Linking.openURL.
                originWhitelist={['*']}
                javaScriptEnabled
                allowFileAccess={false}
                allowFileAccessFromFileURLs={false}
                allowUniversalAccessFromFileURLs={false}
                mixedContentMode="never"
                setSupportMultipleWindows={false}
                onShouldStartLoadWithRequest={(req) => isAllowedVisualWebViewUrl(req.url)}
                onLoadEnd={() => syncWebViews(annotateMode, annotations, pendingSelection)}
                onMessage={(event) => handleWebViewMessage(event, false)}
                style={styles.modalWebView}
              />
            </View>
            <ScrollView
              style={styles.modalAnnotationsScroll}
              contentContainerStyle={styles.modalAnnotationsContent}
            >
              {renderAnnotationControls('modal')}
              {error ? <Text style={styles.errorText}>{error}</Text> : null}
            </ScrollView>
          </View>
        </Modal>
      ) : null}
    </View>
  );
}
