import { useEffect, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import {
  isSourceCommitId,
  SOURCE_VIEW_ACTION_LABELS,
  sourceObservationAge,
  type SourceSelection,
  type SourceStatusController,
  type SourceStatusRowView,
  type SourceStatusSnapshot,
  type SourceStatusViewContext,
} from '@farmslot/protocol';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../components/BottomSheet';
import { useViewToggle } from '../../components/view-state';
import { useSharedClock } from '../../hooks/useSharedClock';
import { baseStyles } from '../../lib/theme';
import { useConnectionStore } from '../../store/connection';
import { useGatewayOutage } from '../../store/gateway-outage';

import { sourceStyles as styles } from './styles/source-status.styles';
import { useSourceStatusController } from './use-source-status-controller';

interface SourceStatusSectionProps {
  context: SourceStatusViewContext;
  onSelectionsChange?: (selections: SourceSelection[]) => void;
  onSelectionStateChange?: (refusal: string | undefined) => void;
}

function SourceRow({
  row,
  snapshot,
  controller,
}: {
  row: SourceStatusRowView;
  snapshot: SourceStatusSnapshot;
  controller: SourceStatusController;
}) {
  const view = snapshot.view!;
  // A dispatch can name an exact commit; a pin follows a branch.
  const refLabel = view.draft ? 'Pushed branch or full commit' : 'Pushed branch';
  return (
    <View style={styles.row} testID={`source-${row.declaration.id}`}>
      <Text style={styles.facts}>{row.declaration.id}</Text>
      {view.editable && (
        <TextInput
          accessibilityLabel={`${refLabel} for ${row.declaration.id}`}
          testID={`source-${row.declaration.id}-branch`}
          placeholder={refLabel}
          placeholderTextColor={styles.placeholder.color}
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.input, !snapshot.canEdit && styles.disabled]}
          value={row.selection?.ref ?? ''}
          editable={snapshot.canEdit}
          onChangeText={(ref) =>
            controller.select({
              sourceId: row.declaration.id,
              selection: view.draft && isSourceCommitId(ref) ? 'commit' : 'branch',
              ref,
            })
          }
        />
      )}
      {row.selectionErrors.map((message) => (
        <Text key={message} style={styles.error}>
          {message}
        </Text>
      ))}
      <View style={styles.actions}>
        {view.draft && (
          <>
            <Pressable
              testID={`source-${row.declaration.id}-main`}
              disabled={!snapshot.canEdit}
              accessibilityRole="button"
              accessibilityState={{ disabled: !snapshot.canEdit }}
              style={[styles.button, !snapshot.canEdit && styles.disabled]}
              onPress={() => controller.select({ sourceId: row.declaration.id, selection: 'main' })}
            >
              <Text style={baseStyles.textPrimary}>Use main</Text>
            </Pressable>
            <Pressable
              disabled={!snapshot.canEdit}
              accessibilityRole="button"
              accessibilityState={{ disabled: !snapshot.canEdit }}
              style={[styles.button, !snapshot.canEdit && styles.disabled]}
              onPress={() => controller.clearSelection(row.declaration.id)}
            >
              <Text style={baseStyles.textPrimary}>Inherit scope</Text>
            </Pressable>
          </>
        )}
        {view.actions.map((action) => (
          <Pressable
            key={action}
            testID={`source-${row.declaration.id}-${action}`}
            disabled={!snapshot.interactive || (action === 'pin' && !row.canPin)}
            accessibilityRole="button"
            accessibilityState={{
              disabled: !snapshot.interactive || (action === 'pin' && !row.canPin),
            }}
            style={[
              styles.button,
              (!snapshot.interactive || (action === 'pin' && !row.canPin)) && styles.disabled,
            ]}
            onPress={() => void controller.apply(action, row.declaration.id)}
          >
            <Text style={baseStyles.textPrimary}>{SOURCE_VIEW_ACTION_LABELS[action]}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** How old the sources on screen are, once that is worth mentioning. */
function useSavedAge(snapshot: SourceStatusSnapshot, visible: boolean): string | undefined {
  const connected = useConnectionStore((state) => state.status === 'connected');
  const outage = useGatewayOutage();
  // A reread in flight or a drop too short to mention says nothing about the held sources.
  const quiet = !snapshot.error && (connected || outage.brief);
  const saved = visible && Boolean(snapshot.view) && snapshot.freshness !== 'ready' && !quiet;
  const now = useSharedClock(1_000, saved);
  return saved ? sourceObservationAge(snapshot.observedAt, now) : undefined;
}

/** Platform wiring only; one protocol controller owns facts, selection validation and mutations. */
export function SourceStatusSection(props: SourceStatusSectionProps) {
  const {
    viewModel: snapshot,
    controller,
    visible,
    viewKey,
  } = useSourceStatusController(
    props.context,
    props.onSelectionsChange,
    props.onSelectionStateChange,
  );
  const [details, setDetails] = useViewToggle(
    `source-details:${props.context.target?.scope ?? 'farm'}:${props.context.target?.targetId ?? ''}`,
  );
  const [open, setOpen] = useState(false);
  const view = snapshot.view;
  useEffect(() => {
    setOpen(false);
  }, [controller, viewKey, props.context.target?.scope, props.context.target?.targetId]);
  useEffect(() => {
    if (!visible || snapshot.hidden) setOpen(false);
  }, [visible, snapshot.hidden]);
  const savedAge = useSavedAge(snapshot, visible);
  if (!visible) return <View style={styles.disclosureSlot} />;
  return (
    <View style={styles.disclosureSlot}>
      <Pressable
        style={styles.disclosure}
        disabled={snapshot.hidden}
        accessibilityRole="button"
        accessibilityLabel="Sources"
        accessibilityState={{ disabled: snapshot.hidden, expanded: open }}
        testID="sources-open"
        onPress={() => setOpen(true)}
      >
        <Text style={baseStyles.textPrimary}>Sources</Text>
        <Text
          style={styles.disclosureSummary}
          numberOfLines={1}
          testID={open ? undefined : 'sources-line'}
        >
          {snapshot.loading
            ? 'Loading…'
            : snapshot.error
              ? 'Could not refresh'
              : snapshot.hidden
                ? ''
                : view?.line}
          {savedAge ? (
            <Text testID={open ? undefined : 'sources-stale'}> · Saved {savedAge}</Text>
          ) : null}
        </Text>
      </Pressable>
      {open && !snapshot.hidden ? (
        <BottomSheet
          visible
          onClose={() => setOpen(false)}
          keyboardAvoiding
          testID="sources-sheet"
          backdropAccessibilityLabel="Close sources"
          header={
            <BottomSheetHeader
              title="Sources"
              subtitle={view ? <Text testID="sources-line">{view.line}</Text> : undefined}
              closeLabel="Close"
              closeAccessibilityLabel="Close sources"
              onClose={() => setOpen(false)}
            />
          }
        >
          <BottomSheetScrollView keyboardShouldPersistTaps="handled">
            <View style={styles.panel} testID="sources-panel">
              {savedAge && (
                <Text style={baseStyles.textSecondary} testID="sources-stale">
                  Stale · {savedAge}
                </Text>
              )}
              {snapshot.unsupported && (
                <Text style={baseStyles.textSecondary} testID="sources-unsupported">
                  Live updates unavailable on this gateway.
                </Text>
              )}
              {snapshot.error && (
                <>
                  <Text style={styles.error} accessibilityRole="alert">
                    {snapshot.error}
                  </Text>
                  <Pressable
                    testID="sources-read-retry"
                    style={styles.button}
                    onPress={() => void controller.refresh()}
                  >
                    <Text style={baseStyles.textPrimary}>Retry</Text>
                  </Pressable>
                </>
              )}
              {snapshot.operationError && (
                <Text
                  style={styles.error}
                  accessibilityRole="alert"
                  testID="sources-operation-error"
                >
                  {snapshot.operationError}
                </Text>
              )}
              {snapshot.notice && <Text style={baseStyles.textPrimary}>{snapshot.notice}</Text>}
              {snapshot.pending && (
                <>
                  <Text style={baseStyles.textPrimary}>{snapshot.pendingLabel}</Text>
                  <Pressable
                    testID="sources-retry"
                    disabled={!snapshot.canRetry}
                    style={styles.button}
                    onPress={() => void controller.retry()}
                  >
                    <Text style={baseStyles.textPrimary}>Retry this request</Text>
                  </Pressable>
                </>
              )}
              {view?.errors.map((error, index) => (
                <Text key={index} style={styles.error} testID="sources-status-error">
                  {error.nodeId ?? error.sourceId ?? error.project}: {error.reason}
                </Text>
              ))}
              {view &&
                snapshot.controls &&
                view.rows.map((row) => (
                  <SourceRow
                    key={row.declaration.id}
                    row={row}
                    snapshot={snapshot}
                    controller={controller}
                  />
                ))}
              {view && view.rows.length > 0 && (
                <>
                  <Pressable
                    testID="sources-details-toggle"
                    accessibilityRole="button"
                    style={styles.button}
                    onPress={() => setDetails(!details)}
                  >
                    <Text style={baseStyles.textSecondary}>
                      {details ? 'Hide details' : 'Details'}
                    </Text>
                  </Pressable>
                  {details &&
                    view.rows.map((row) => (
                      <View key={row.declaration.id} style={styles.row}>
                        <Text style={styles.facts}>{row.summary}</Text>
                        {row.details.map((line, index) => (
                          <Text key={index} style={styles.facts}>
                            {line}
                          </Text>
                        ))}
                      </View>
                    ))}
                </>
              )}
            </View>
          </BottomSheetScrollView>
        </BottomSheet>
      ) : null}
    </View>
  );
}

export function NodeSourceStatusDisclosure({ nodeId }: { nodeId: string }) {
  const [expanded, setExpanded] = useViewToggle(`node-sources:${nodeId}`);
  return (
    <View>
      <Pressable testID={`node-${nodeId}-sources`} onPress={() => setExpanded(!expanded)}>
        <Text style={baseStyles.textSecondary}>Sources</Text>
      </Pressable>
      {expanded && (
        <SourceStatusSection
          context={{
            target: { scope: 'node', targetId: nodeId },
            actions: ['sync', 'pin', 'unpin'],
          }}
        />
      )}
    </View>
  );
}
