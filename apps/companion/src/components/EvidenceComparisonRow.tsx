import React, { useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  evidenceClaimHeading,
  type EvidenceReviewClip,
  type EvidenceReviewComparisonMedia,
  evidenceRowLayout,
} from '@farmslot/adapter-sdk/evidence';
import type { SelfPrincipalSummary } from '@farmslot/protocol';
import { acceptanceClaimLabel, acceptanceClaimRows } from '@farmslot/review-dispatch';

import { colors, fonts, radii, spacing } from '../lib/theme';

import { BeforeAfterPreview } from './BeforeAfterPreview';
import { inlineMediaKey, pairVideoSide } from './evidence-inline-clip-model';
import {
  AnnotateCapture,
  comparisonArtifact,
  EvidenceComparisonSlots,
  type EvidenceComparisonSlotsProps,
} from './EvidenceComparisonSlots';
import { VisualClaimJudgment } from './VisualClaimJudgment';

type SharedProps = Omit<EvidenceComparisonSlotsProps, 'layout'>;

interface EvidenceComparisonRowProps extends SharedProps {
  reviewer?: SelfPrincipalSummary | null;
  active: boolean;
  onRecordVisualReview?: React.ComponentProps<typeof VisualClaimJudgment>['onRecord'];
  onChanged(): void;
  onRowLayout(offset: number): void;
}

/** One criterion in Compare by AC: a Before/After pair, a single proof card or one line. */
export function EvidenceComparisonRow({
  reviewer,
  active,
  onRecordVisualReview,
  onChanged,
  onRowLayout,
  ...shared
}: EvidenceComparisonRowProps) {
  const { row, evidenceModel } = shared;
  const layout = evidenceRowLayout(row);
  const judgment = evidenceModel
    .judgmentRows(reviewer ?? null)
    .find((entry) => entry.claim.id === row.claim.id);
  const compact = layout.kind === 'compact';
  const verdict = [
    acceptanceClaimLabel(
      acceptanceClaimRows({ claims: [row.claim], recording: evidenceModel.recording })[0],
    ),
    ...(row.claim.reviewLabels ?? []),
  ].join(' · ');
  return (
    <View
      testID={`companion-evidence-row-${row.claim.id}-${layout.kind}`}
      style={[styles.card, compact && styles.compactCard, active && styles.cardActive]}
      onLayout={(event) => onRowLayout(event.nativeEvent.layout.y)}
    >
      <View style={compact ? styles.compactLine : undefined}>
        {compact ? (
          <CompactHeading claimId={row.claim.id} text={evidenceClaimHeading(row.claim)} />
        ) : (
          <Text style={styles.heading}>{evidenceClaimHeading(row.claim)}</Text>
        )}
        <Text style={styles.verdict}>{verdict}</Text>
        {row.sourceUrl ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => {
              if (row.sourceUrl) void Linking.openURL(row.sourceUrl);
            }}
          >
            <Text style={styles.link}>Original Jira AC</Text>
          </Pressable>
        ) : null}
      </View>
      {judgment ? <VisualClaimJudgment row={judgment} onRecord={onRecordVisualReview} /> : null}
      {compact ? null : (
        <>
          <CaptureChoosers row={row} evidenceModel={evidenceModel} onChanged={onChanged} />
          {layout.kind === 'pair' && row.selectedBefore && row.selectedAfter ? (
            <ComparisonPair {...shared} before={row.selectedBefore} after={row.selectedAfter} />
          ) : (
            <EvidenceComparisonSlots {...shared} layout={layout} />
          )}
          <CaptureLinks {...shared} more={layout.more} unavailable={layout.unavailable} />
        </>
      )}
    </View>
  );
}

/** One line until pressed: a long criterion has nowhere else to be read in full. */
function CompactHeading({ claimId, text }: { claimId: string; text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Pressable
      testID={`companion-evidence-heading-${claimId}`}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      onPress={() => setExpanded((previous) => !previous)}
      style={styles.compactHeading}
    >
      <Text style={[styles.heading, styles.compactText]} numberOfLines={expanded ? undefined : 1}>
        {text}
      </Text>
    </Pressable>
  );
}

function CaptureChoosers({
  row,
  evidenceModel,
  onChanged,
}: Pick<EvidenceComparisonRowProps, 'row' | 'evidenceModel' | 'onChanged'>) {
  return (['before', 'after'] as const).map((role) =>
    row[role].length > 1 ? (
      <View key={role}>
        <Text style={styles.verdict}>Choose {role}</Text>
        {row[role].map((media) => (
          <Pressable
            key={media.identity}
            onPress={() => {
              evidenceModel.chooseComparisonMedia(row.claim.id, role, media.identity);
              onChanged();
            }}
          >
            <Text style={styles.link}>{media.name}</Text>
          </Pressable>
        ))}
      </View>
    ) : null,
  );
}

function ComparisonPair({
  before,
  after,
  row,
  evidenceModel,
  runId,
  authHeaders,
  artifactMetaByPath,
  artifactUrl,
  open,
  onAnnotateVisual,
  activeInlineKey,
  onInlineClip,
}: SharedProps & {
  before: EvidenceReviewComparisonMedia;
  after: EvidenceReviewComparisonMedia;
}) {
  const claimId = row.claim.id;
  const pair = {
    stem: claimId,
    before: comparisonArtifact(before, artifactUrl(before.artifactPath)),
    after: comparisonArtifact(after, artifactUrl(after.artifactPath)),
  };
  return (
    <>
      <BeforeAfterPreview
        evidenceModel={evidenceModel}
        testIdPrefix={`companion-evidence-comparison-${claimId}`}
        pair={pair}
        authHeaders={authHeaders}
        title={row.claim.text}
        allowFullscreen={false}
        inlineVideo={{
          activeSide: pairVideoSide(activeInlineKey, claimId),
          activate: (role) =>
            onInlineClip({ type: 'activate', key: inlineMediaKey(claimId, role) }),
        }}
        onOpenArtifact={(path) => {
          const media = [before, after].find((entry) => entry.artifactPath === path);
          if (media) evidenceModel.selectComparisonMedia(media.identity);
          open(path);
        }}
      />
      {onAnnotateVisual ? (
        <View style={styles.actions}>
          {(['before', 'after'] as const).map((role) =>
            pair[role].mediaType === 'image' ? (
              <AnnotateCapture
                key={role}
                testID={`companion-evidence-annotate-${claimId}-${role}`}
                action={`Annotate ${role}`}
                label={`${claimId} · ${role === 'before' ? 'Before' : 'After'}`}
                media={pair[role]}
                runId={runId}
                authHeaders={authHeaders}
                artifactMetaByPath={artifactMetaByPath}
                onAnnotateVisual={onAnnotateVisual}
              />
            ) : null,
          )}
        </View>
      ) : null}
    </>
  );
}

function clipSeconds(clip: EvidenceReviewClip): string {
  return `${((clip.momentMs ?? clip.startMs) / 1000).toFixed(3)}s`;
}

/** Everything else recorded for the criterion, one tappable line each. */
function CaptureLinks({
  row,
  evidenceModel,
  open,
  more,
  unavailable,
}: SharedProps & {
  more: readonly EvidenceReviewComparisonMedia[];
  unavailable: readonly EvidenceReviewComparisonMedia[];
}) {
  const claimId = row.claim.id;
  const openMedia = (media: EvidenceReviewComparisonMedia) => {
    evidenceModel.selectComparisonMedia(media.identity);
    open(media.artifactPath);
  };
  const { primaryClip } = row;
  return (
    <>
      {row.primaryFiles.map((file, index) => (
        <Pressable
          key={file.artifactPath}
          testID={`companion-selected-proof-file-${claimId}-${index}`}
          onPress={() => {
            evidenceModel.selectClaim(claimId, file.artifactPath);
            open(file.artifactPath);
          }}
        >
          <Text style={styles.link}>Selected file · {file.name}</Text>
        </Pressable>
      ))}
      {[
        ...more.map((media) => ({ media, note: media.limitation ?? 'Proof' })),
        ...unavailable.map((media) => ({
          media,
          note: media.limitation ?? 'Unavailable for comparison',
        })),
        ...row.review.map((media) => ({ media, note: media.limitation ?? 'Review' })),
      ].map(({ media, note }) => (
        <Pressable key={media.identity} onPress={() => openMedia(media)}>
          <Text style={styles.link}>
            {media.name} · {note}
          </Text>
        </Pressable>
      ))}
      {[...row.before, ...row.after, ...row.review, ...row.proof].flatMap((media) =>
        media.clips.map((clip, index) => (
          <Pressable
            key={`${media.identity}:${index}`}
            onPress={() => {
              evidenceModel.selectComparisonMedia(media.identity);
              evidenceModel.cueClip(index);
              open(evidenceModel.artifactPath(clip.videoPath));
            }}
          >
            <Text style={styles.link}>
              Video {clipSeconds(clip)} · {media.name}
            </Text>
          </Pressable>
        )),
      )}
      {primaryClip ? (
        <Pressable
          onPress={() => {
            evidenceModel.selectClaim(claimId);
            evidenceModel.cueClip(0);
            open(evidenceModel.artifactPath(primaryClip.videoPath));
          }}
        >
          <Text style={styles.link}>
            Video {clipSeconds(primaryClip)} · {primaryClip.caption}
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    padding: spacing.lg,
  },
  cardActive: { borderColor: colors.accent },
  compactCard: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  compactLine: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  compactHeading: { flex: 1 },
  compactText: { fontSize: fonts.sizeSm },
  heading: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '800' },
  verdict: { color: colors.textMuted, fontSize: fonts.sizeXs },
  link: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '900' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.sm },
});
