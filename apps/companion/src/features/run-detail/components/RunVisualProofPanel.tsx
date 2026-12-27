import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  previewRunVisuals,
  runVisualCountLabel,
  runVisualEmptyLabel,
} from '@farmslot/review-dispatch';

import { ArtifactImage } from '../../../components/ArtifactImage';
import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { MediaViewer } from '../../../components/MediaViewer';
import { type ArtifactHttpHeaders, artifactUrlForEntry } from '../../../lib/artifact-url';
import { evidenceMediaItems } from '../../../lib/evidence-media-items';
import {
  type CompanionRunVisual,
  type CompanionVisualEvidence,
  visualArtifactEntry,
  visualPairForPreview,
  visualUrl,
} from '../run-visual-proof';
import { styles } from '../styles/run-visual-proof.styles';

/** Two rows of three; the viewer steps through every capture. */
const PREVIEW_LIMIT = 6;

/** The run's screenshots and videos, first on the Evidence tab; each opens in the viewer. */
export function RunVisualProofPanel({
  evidence,
  loading,
  runId,
  gatewayUrl,
  authHeaders,
  evidenceModel,
  onOpenAll,
}: {
  evidence: CompanionVisualEvidence;
  /** More captures may arrive: the run's detail or its recipe attempts are still being read. */
  loading: boolean;
  runId: string;
  gatewayUrl: string;
  authHeaders: ArtifactHttpHeaders;
  evidenceModel: EvidenceReviewModel;
  onOpenAll: () => void;
}) {
  const [openUri, setOpenUri] = useState<string | null>(null);
  const { pairs, visuals } = evidence;
  const urlFor = (visual: CompanionRunVisual) => visualUrl(gatewayUrl, runId, visual);
  const items = useMemo(
    () =>
      evidenceMediaItems(
        visuals.map(visualArtifactEntry),
        (artifact) => artifactUrlForEntry(gatewayUrl, runId, artifact),
        authHeaders,
      ),
    [authHeaders, gatewayUrl, runId, visuals],
  );
  if (!visuals.length)
    return (
      <View style={styles.card} testID="companion-run-visual-proof">
        <Text style={styles.empty} testID="companion-run-visual-empty">
          {runVisualEmptyLabel({ missingCount: evidence.missingCount, loading })}
        </Text>
      </View>
    );

  const [pair] = pairs;
  const shown = pair
    ? visuals.filter(({ key }) => key !== pair.before.key && key !== pair.after.key)
    : visuals;
  return (
    <View style={styles.card} testID="companion-run-visual-proof">
      <View style={styles.header}>
        <Text style={styles.title}>Visual proof</Text>
        <Text style={styles.count} testID="companion-run-visual-count">
          {runVisualCountLabel(evidence)}
        </Text>
      </View>
      {pair ? (
        <BeforeAfterPreview
          pair={visualPairForPreview(pair, urlFor)}
          evidenceModel={evidenceModel}
          authHeaders={authHeaders}
          onOpenBefore={() => setOpenUri(urlFor(pair.before))}
          onOpenAfter={() => setOpenUri(urlFor(pair.after))}
          testIdPrefix="companion-run-before-after-primary"
          eyebrow="Acceptance criterion"
          title="Before → after"
          hint={pairs.length > 1 ? `1 of ${pairs.length} pairs` : 'Swipe to compare'}
          imageHeight={160}
        />
      ) : null}
      <View style={styles.grid}>
        {previewRunVisuals(shown, PREVIEW_LIMIT).map((visual) => (
          <VisualTile
            key={visual.key}
            visual={visual}
            uri={urlFor(visual)}
            authHeaders={authHeaders}
            onOpen={setOpenUri}
          />
        ))}
      </View>
      {shown.length > PREVIEW_LIMIT ? (
        <Pressable
          accessibilityRole="button"
          onPress={onOpenAll}
          style={styles.viewAll}
          testID="companion-run-visual-all"
        >
          <Text style={styles.viewAllText}>View all {visuals.length} captures</Text>
        </Pressable>
      ) : null}
      {openUri ? (
        <MediaViewer
          testID="companion-run-visual-viewer"
          visible
          uri={openUri}
          items={items}
          authHeaders={authHeaders}
          initialIndex={Math.max(
            items.findIndex(({ uri }) => uri === openUri),
            0,
          )}
          onClose={() => setOpenUri(null)}
        />
      ) : null}
    </View>
  );
}

function VisualTile({
  visual,
  uri,
  authHeaders,
  onOpen,
}: {
  visual: CompanionRunVisual;
  uri: string;
  authHeaders: ArtifactHttpHeaders;
  onOpen: (uri: string) => void;
}) {
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const fail = () => setFailedUri(uri);
  const video = visual.kind === 'video';
  return (
    <Pressable
      accessibilityLabel={`${video ? 'Play video' : 'Open screenshot'} ${visual.label}`}
      accessibilityRole="button"
      onPress={() => onOpen(uri)}
      style={styles.tile}
      testID={`companion-run-visual-${visual.kind}`}
    >
      <View style={styles.media}>
        {video ? (
          <>
            <View style={styles.play}>
              <Text style={styles.playGlyph}>▶</Text>
            </View>
            <Text style={styles.videoTag}>Video</Text>
          </>
        ) : failedUri === uri ? (
          <Text style={styles.label}>Could not load</Text>
        ) : (
          <ArtifactImage
            artifact={visualArtifactEntry(visual)}
            uri={uri}
            authHeaders={authHeaders}
            onError={fail}
            onReadFailure={fail}
            resizeMode="cover"
            style={styles.image}
          />
        )}
      </View>
      <Text style={styles.label} numberOfLines={1}>
        {visual.label}
      </Text>
    </Pressable>
  );
}
