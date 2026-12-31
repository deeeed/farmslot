import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Pressable,
  Text,
  useColorScheme,
  View,
  type ViewStyle,
} from 'react-native';

import { acceptanceClaimField } from '@farmslot/protocol';
import {
  acceptanceClaimLabel,
  type AcceptanceClaimRow,
  canDraftCriterion,
  type CriterionDraft,
  type CriterionDraftActions,
} from '@farmslot/review-dispatch';
import { publicationGateColors } from '@farmslot/theme';

import { openSourceLink } from '../lib/open-source-link';
import { fonts } from '../lib/theme';

import { ReviewVoiceInput, useForgetReviewVoice } from './ReviewVoiceInput';
import { useViewState } from './view-state';
import { VisualClaimJudgment } from './VisualClaimJudgment';

function ClaimState({
  claim,
  palette,
}: {
  claim: AcceptanceClaimRow;
  palette: (typeof publicationGateColors)['light' | 'dark'];
}) {
  const opacity = useRef(new Animated.Value(1)).current;
  const previous = useRef(claim.state);
  useEffect(() => {
    if (previous.current === claim.state) return;
    previous.current = claim.state;
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (!active || reduced) return;
      opacity.setValue(0.45);
      Animated.timing(opacity, { toValue: 1, duration: 180, useNativeDriver: true }).start();
    });
    return () => {
      active = false;
      opacity.stopAnimation();
    };
  }, [claim.state, opacity]);
  return (
    <Animated.Text
      accessibilityLabel={[claim.state, claim.detail].filter(Boolean).join('. ')}
      style={{
        opacity,
        // A status, not a control: a tinted pill with no outline.
        color: palette[claim.tone],
        backgroundColor: palette[`${claim.tone}Surface`],
        borderRadius: 999,
        overflow: 'hidden',
        paddingHorizontal: 10,
        paddingVertical: 2,
        fontWeight: '600',
        alignSelf: 'flex-start',
      }}
    >
      {acceptanceClaimLabel(claim)}
    </Animated.Text>
  );
}

/** A confirmation and a skip are different drafts: neither takes what was said for the other. */
const noteField = ({ claimId, choice }: CriterionDraft) => `note:${choice}:${claimId}`;

/** Drops a criterion's draft, with what was dictated for its note. */
function CriterionUndo({
  draft,
  style,
  color,
  disabled,
  onUndo,
}: {
  draft: CriterionDraft;
  style: ViewStyle;
  color: string;
  disabled: boolean;
  onUndo: () => void;
}) {
  const forgetVoice = useForgetReviewVoice();
  return (
    <Pressable
      style={style}
      accessibilityRole="button"
      testID={`criterion-undo-${draft.claimId}`}
      disabled={disabled}
      onPress={() => {
        forgetVoice(noteField(draft));
        onUndo();
      }}
    >
      <Text style={{ color }}>Undo</Text>
    </Pressable>
  );
}

/** One AC list for gates, previews and evidence panels. */
export function AcceptanceClaimList({
  rows,
  disabled,
  onRecord,
  onFocus,
  canFocus,
  renderDetails,
  hasDetails,
  onBusyChange,
  drafts,
  testIDPrefix = 'companion-ac-row',
}: {
  rows: readonly AcceptanceClaimRow[];
  drafts?: CriterionDraftActions;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onRecord?: (id: string, verdict: 'confirmed' | 'rejected', reason?: string) => Promise<void>;
  onFocus?: (id: string) => void;
  /** False hides a row's Review evidence: there is nothing for it to open. */
  canFocus?: (id: string) => boolean;
  renderDetails?: (id: string) => ReactNode;
  /** Whether a row has anything behind "More"; without it, More shows whenever there are details. */
  hasDetails?: (id: string) => boolean;
  testIDPrefix?: string;
}) {
  const appearance = useColorScheme();
  const palette = publicationGateColors[appearance === 'light' ? 'light' : 'dark'];
  const [busy, setBusy] = useState(false);
  const submitting = Boolean(drafts?.model.submissionActionId);
  const view = useViewState();
  const expanded = new Set(
    rows.filter((claim) => view.get(acceptanceClaimField(claim.id))).map((claim) => claim.id),
  );
  const setExpanded = (update: (previous: ReadonlySet<string>) => Set<string>) =>
    view.update((values) => {
      const current = new Set(
        rows.filter((claim) => values.get(acceptanceClaimField(claim.id))).map((claim) => claim.id),
      );
      const next = update(current);
      for (const claim of rows) values.set(acceptanceClaimField(claim.id), next.has(claim.id));
    });
  const button = {
    minHeight: 44,
    minWidth: 44,
    padding: 12,
    justifyContent: 'center' as const,
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 8,
    backgroundColor: palette.surface,
  };
  return (
    <View accessibilityLabel="Acceptance criteria">
      {rows.map((claim) => (
        <View
          key={claim.id}
          testID={`${testIDPrefix}-${claim.id}`}
          style={{
            paddingVertical: 6,
            paddingHorizontal: 12,
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            borderTopWidth: 1,
            borderColor: palette.border,
            backgroundColor: palette.background,
          }}
        >
          <Text
            style={{
              color: palette.secondary,
              fontSize: fonts.sizeMd,
              fontWeight: '600',
              minWidth: 44,
            }}
          >
            {claim.id}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${claim.text} Expand criterion`}
            accessibilityState={{ expanded: expanded.has(claim.id) }}
            style={{ flex: 1, minWidth: 150, minHeight: 44, justifyContent: 'center' }}
            onPress={() =>
              setExpanded((previous) => {
                const next = new Set(previous);
                if (next.has(claim.id)) next.delete(claim.id);
                else next.add(claim.id);
                return next;
              })
            }
          >
            <Text
              numberOfLines={expanded.has(claim.id) ? undefined : 2}
              style={{ color: palette.text, fontSize: fonts.sizeMd }}
            >
              {claim.text}
            </Text>
          </Pressable>
          <ClaimState claim={claim} palette={palette} />
          {canFocus?.(claim.id) === false ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Review evidence for ${claim.id}`}
              onPress={() => onFocus?.(claim.id)}
              disabled={!onFocus}
              style={button}
            >
              <Text style={{ color: palette.text }}>
                Review evidence
                {claim.judgment?.media.clip
                  ? ` · ${Math.floor(claim.judgment.media.clip.startMs / 1000)}s`
                  : ''}
              </Text>
            </Pressable>
          )}
          {drafts && claim.source && canDraftCriterion(claim.source) ? (
            <View style={{ width: '100%', flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {claim.draft ? (
                <CriterionUndo
                  draft={claim.draft}
                  style={button}
                  color={palette.text}
                  disabled={disabled || busy || submitting}
                  onUndo={() => drafts.model.undo(claim.id)}
                />
              ) : (
                <>
                  <Pressable
                    style={button}
                    accessibilityRole="button"
                    testID={`criterion-confirm-${claim.id}`}
                    disabled={disabled || busy || submitting || !drafts.model.ready}
                    onPress={() => drafts.choose(claim.id, 'confirm')}
                  >
                    <Text style={{ color: palette.text }}>Confirm</Text>
                  </Pressable>
                  <Pressable
                    style={button}
                    accessibilityRole="button"
                    testID={`criterion-skip-${claim.id}`}
                    disabled={
                      disabled ||
                      busy ||
                      submitting ||
                      !drafts.model.ready ||
                      !drafts.canSkip(claim.id)
                    }
                    onPress={() => drafts.choose(claim.id, 'skip')}
                  >
                    <Text style={{ color: palette.text }}>Skip</Text>
                  </Pressable>
                </>
              )}
              {claim.draft ? (
                <Text style={{ color: palette.secondary }}>Pending approval</Text>
              ) : null}
              {claim.draft?.choice !== 'confirm' && drafts.skipDisabledReason?.(claim.id) ? (
                <Text style={{ color: palette.secondary }}>
                  {drafts.skipDisabledReason(claim.id)}
                </Text>
              ) : null}
              {claim.draft ? (
                <ReviewVoiceInput
                  about={noteField(claim.draft)}
                  testID={`criterion-note-${claim.id}`}
                  accessibilityLabel={claim.draft.choice === 'skip' ? 'Skip reason' : 'Note'}
                  value={claim.draft.note}
                  editable={!disabled && !busy && !submitting}
                  onChangeText={(note) => drafts.choose(claim.id, claim.draft!.choice, note)}
                  style={{ ...button, color: palette.text, flex: 1 }}
                  containerStyle={{ width: '100%' }}
                  returnKeyType="done"
                />
              ) : null}
              {drafts.model.error &&
              (!drafts.model.error.claimId || drafts.model.error.claimId === claim.id) ? (
                <>
                  <Text accessibilityRole="alert">{drafts.model.error.message}</Text>
                  <Pressable style={button} onPress={drafts.model.error.retry}>
                    <Text style={{ color: palette.text }}>Retry</Text>
                  </Pressable>
                </>
              ) : null}
            </View>
          ) : null}
          {!drafts && claim.judgment && claim.judgment.claim.status?.proofMode !== 'state' ? (
            <VisualClaimJudgment
              place={testIDPrefix}
              row={claim.judgment}
              onRecord={onRecord}
              disabled={disabled || busy || submitting}
              onBusyChange={(value) => {
                setBusy(value);
                onBusyChange?.(value);
              }}
            />
          ) : null}
          {renderDetails && (hasDetails?.(claim.id) ?? true) ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`More actions for ${claim.id}`}
                accessibilityState={{ expanded: expanded.has(claim.id) }}
                onPress={() =>
                  setExpanded((previous) => {
                    const next = new Set(previous);
                    if (next.has(claim.id)) next.delete(claim.id);
                    else next.add(claim.id);
                    return next;
                  })
                }
                style={button}
              >
                <Text style={{ color: palette.text }}>More</Text>
              </Pressable>
            </>
          ) : null}
          {expanded.has(claim.id) ? (
            <View style={{ width: '100%', gap: 8 }}>
              {claim.detail ? (
                <Text style={{ color: palette.secondary }}>{claim.detail}</Text>
              ) : null}
              {claim.origin ? (
                <View testID="companion-acceptance-origin">
                  <Pressable
                    style={{ minHeight: 44, justifyContent: 'center' }}
                    disabled={!claim.origin.url}
                    accessibilityRole="link"
                    onPress={() => {
                      if (claim.origin?.url) openSourceLink(claim.origin.url);
                    }}
                  >
                    <Text style={{ color: palette.secondary }}>{claim.origin.label}</Text>
                  </Pressable>
                  <Text style={{ color: palette.secondary }}>
                    {claim.origin.body ?? claim.origin.reference}
                  </Text>
                </View>
              ) : null}
              {hasDetails?.(claim.id) === false ? null : renderDetails?.(claim.id)}
            </View>
          ) : null}
        </View>
      ))}
    </View>
  );
}
