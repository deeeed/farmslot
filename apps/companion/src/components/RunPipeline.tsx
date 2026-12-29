import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  type LayoutChangeEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {
  type Run,
  runElapsedTimeView,
  type RunListRow,
  type RunStep,
  runStepDisplayDetail,
  type RunStepDisplayStatus,
  type TaskProgressStructured,
} from '@farmslot/protocol';
import {
  ciWatchStatusView,
  runActivityStepStatus,
  runActivityView,
  runRecoveredReviewFailures,
} from '@farmslot/review-dispatch';

import { useRunChecklistProgress } from '../hooks/useRunChecklistProgress';
import { useSharedClock } from '../hooks/useSharedClock';
import { toast } from '../lib/feedback';
import {
  companionPipelineStepColor,
  pipelineFocusIndex,
  pipelineFocusOffset,
  resolveRunPipelineSummaryDisplay,
} from '../lib/run-status-display';
import { colors, fonts, spacing, tabularNums } from '../lib/theme';

import { RunChecklistProgress } from './RunChecklistProgress';

function shortName(name: string): string {
  return name
    .replace('human-gate', 'gate')
    .replace('ci-watch', 'CI')
    .replace('find-slot', 'slot')
    .replace('write-task', 'task');
}

function formatStepDuration(ms: number): string {
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return `${Math.round(ms / 1000)}s`;
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h${mins % 60}m`;
}

function stepDuration(step: RunStep, nowMs: number): string | null {
  if (step.durationMs != null && step.durationMs > 0) {
    return formatStepDuration(step.durationMs);
  }
  if (step.status !== 'running' || !step.startedAt) return null;
  const startedAt = Date.parse(step.startedAt);
  if (!Number.isFinite(startedAt)) return null;
  return formatStepDuration(Math.max(0, nowMs - startedAt));
}

function RunCIWatchStatus({ run }: { run: RunListRow }) {
  const view = ciWatchStatusView(run);
  return view ? (
    <Text
      testID="ci-watch-status"
      accessibilityLabel={view.description}
      style={{ color: colors.textSecondary, fontSize: fonts.sizeSm, lineHeight: 18 }}
    >
      {view.label}
    </Text>
  ) : null;
}

export function RunElapsedTime({ run }: { run: RunListRow }) {
  const timing = runElapsedTimeView({ ...run, steps: runActivityView(run)?.steps ?? run.steps });
  useSharedClock(60_000, timing.live);
  return (
    <Text
      testID="run-elapsed-time"
      numberOfLines={1}
      style={[tabularNums, { color: colors.textMuted, fontSize: fonts.sizeSm, flexShrink: 1 }]}
    >
      {timing.label}
    </Text>
  );
}

/** False while the list holding these pipelines is hidden: clocks and checklist reads pause. */
export const RunPipelineLiveContext = createContext(true);

/** The mini pipeline's derived state, recomputed only when the run changes. */
interface RunPipelineMiniView {
  run: RunListRow;
  activity: ReturnType<typeof runActivityView>;
  isCancelled: boolean;
  reasons: Map<string, string>;
  visible: RunStep[];
  statuses: RunStepDisplayStatus[];
  active: RunStep | undefined;
  activeStatus: RunStepDisplayStatus | undefined;
  remaining: number;
  allDone: boolean;
  blocked: RunStep | undefined;
  detail: string | undefined;
}

function runPipelineMiniView(run: RunListRow): RunPipelineMiniView {
  const activity = runActivityView(run);
  const isCancelled = run.status === 'cancelled';
  const failures = runRecoveredReviewFailures(run);
  const reasons = new Map(failures.map((step) => [step.name, step.reason]));
  const visible = (activity?.steps ?? run.steps)
    .filter((s) => s.status !== 'skipped')
    .flatMap((step) => (step.name === 'review' ? [step, ...failures] : [step]));
  const statuses = visible.map((s) => runActivityStepStatus(run, s));
  const runningIdx = statuses.indexOf('running');
  const nextIdx = statuses.indexOf('pending');
  const labelIdx = runningIdx >= 0 ? runningIdx : nextIdx >= 0 ? nextIdx : visible.length - 1;
  const active = visible[labelIdx];
  const activeStatus = statuses[labelIdx];
  const remaining = active
    ? statuses.slice(labelIdx + 1).filter((status) => status === 'pending').length
    : 0;
  const allDone = visible.every((s, i) => statuses[i] === 'done' || reasons.has(s.name));
  const blockedIdx = statuses.indexOf('blocked');
  const blocked = blockedIdx >= 0 ? visible[blockedIdx] : undefined;
  const shown = blocked ?? active;
  return {
    run,
    activity,
    isCancelled,
    reasons,
    visible,
    statuses,
    active,
    activeStatus,
    remaining,
    allDone,
    blocked,
    detail: shown ? runStepDisplayDetail(run, shown) : active?.detail,
  };
}

/** Only the label re-renders on the clock, for the running step's duration. */
function RunPipelineMiniSummary({ view }: { view: RunPipelineMiniView }) {
  const { run, activity, isCancelled, active, activeStatus, remaining, allDone, blocked, detail } =
    view;
  const live = useContext(RunPipelineLiveContext);
  const nowMs = useSharedClock(1_000, Boolean(activity) && live);
  const duration = active ? stepDuration(active, nowMs) : null;
  const activeStepLabel =
    active && activeStatus !== 'failed'
      ? `${shortName(active.name)}${duration ? ` · ${duration}` : ''}${remaining > 0 ? ` · +${remaining}` : ''}`
      : undefined;
  const summary = resolveRunPipelineSummaryDisplay({
    run,
    activityLabel: activity?.label,
    activeDuration: duration,
    allDone,
    blocked: Boolean(blocked),
    activeStepLabel,
  });
  return (
    <View style={miniStyles.summary}>
      <Text style={[miniStyles.label, { color: summary.color }]} numberOfLines={1}>
        {summary.label}
      </Text>
      {/* A blocked run's label already carries its reason. */}
      {!activity && !allDone && !isCancelled && detail && !summary.label.includes(detail) ? (
        <Text style={miniStyles.detail} numberOfLines={2}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

/** Checklist reads refresh on their own cadence; only this row re-renders for them. */
function RunPipelineMiniChecklist({ run }: { run: RunListRow }) {
  const live = useContext(RunPipelineLiveContext);
  const checklist = useRunChecklistProgress(run, live);
  return (
    <RunChecklistProgress
      run={run}
      progress={checklist?.progress}
      error={checklist?.error}
      stale={checklist?.stale}
      observedAt={checklist?.observedAt}
    />
  );
}

export function RunPipelineMini({ run }: { run: RunListRow }) {
  const view = useMemo(() => runPipelineMiniView(run), [run]);
  if (view.visible.length === 0) return null;

  return (
    <View>
      <View style={miniStyles.container}>
        <View style={miniStyles.bars}>
          {view.visible.map((step, i) => {
            const vis = view.statuses[i];
            const reason = view.reasons.get(step.name);
            return (
              <Pressable
                accessibilityLabel={reason ?? step.name}
                accessibilityHint={reason}
                disabled={!reason}
                hitSlop={20}
                onPress={() => reason && toast.info('Review attempt recovered', reason)}
                key={`${step.name}-${i}`}
                style={[
                  miniStyles.segment,
                  { backgroundColor: companionPipelineStepColor(run.status, vis, reason) },
                  vis === 'pending' && miniStyles.segmentPending,
                  vis === 'done' && miniStyles.segmentDone,
                  vis === 'skipped' && miniStyles.segmentPending,
                ]}
              />
            );
          })}
        </View>
        <RunPipelineMiniSummary view={view} />
      </View>
      <RunPipelineMiniChecklist run={run} />
      <RunCIWatchStatus run={run} />
    </View>
  );
}

/**
 * Brings the step a run is at into view: a long pipeline would otherwise end at the screen's edge,
 * under the floating button. It scrolls once per step, so a reader can look around in between.
 */
function usePipelineFocus(focus: number) {
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const columns = useRef(new Map<number, { x: number; width: number }>());
  const size = useRef({ viewport: 0, content: 0 });
  const revealed = useRef(-1);
  const reveal = useCallback(() => {
    const step = columns.current.get(focus);
    const { viewport, content } = size.current;
    if (!step || !viewport || !content || revealed.current === focus) return;
    revealed.current = focus;
    scrollRef.current?.scrollTo({
      x: pipelineFocusOffset(step, viewport, content),
      animated: false,
    });
  }, [focus]);
  useEffect(reveal, [reveal]);
  return {
    scrollRef,
    onColumnLayout: (index: number, { nativeEvent }: LayoutChangeEvent) => {
      columns.current.set(index, nativeEvent.layout);
      reveal();
    },
    onLayout: ({ nativeEvent }: LayoutChangeEvent) => {
      const { width } = nativeEvent.layout;
      // A turned phone shows another part of it.
      if (width !== size.current.viewport) revealed.current = -1;
      size.current.viewport = width;
      reveal();
    },
    onContentSizeChange: (width: number) => {
      size.current.content = width;
      reveal();
    },
  };
}

export function RunPipelineFull({
  run,
  onStepPress,
  taskProgress,
}: {
  run: Run;
  taskProgress?: TaskProgressStructured | null;
  onStepPress?: (stepName: string, index: number) => void;
}) {
  const { steps } = run;
  const activity = runActivityView(run);
  const nowMs = useSharedClock(1_000, Boolean(activity));
  const visible = (activity?.steps ?? steps).filter((s) => s.status !== 'skipped');
  const eff = (s: RunStep) => runActivityStepStatus(run, s);
  const { scrollRef, onColumnLayout, onLayout, onContentSizeChange } = usePipelineFocus(
    pipelineFocusIndex(visible.map(eff)),
  );
  if (visible.length === 0) return null;

  return (
    <View>
      <ScrollView
        ref={scrollRef}
        horizontal
        onLayout={onLayout}
        onContentSizeChange={onContentSizeChange}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={fullStyles.scrollContent}
      >
        {visible.map((step, i) => {
          const vis = eff(step);
          const color = companionPipelineStepColor(run.status, vis);
          const prevDone = i > 0 && eff(visible[i - 1]) === 'done';
          const ownerName = step.name === activity?.nodeId ? activity.ownerStepName : step.name;
          return (
            <React.Fragment key={`${step.name}-${i}`}>
              {i > 0 && (
                <View style={fullStyles.connectorWrap}>
                  <View
                    style={[
                      fullStyles.connector,
                      {
                        backgroundColor: prevDone
                          ? colors.statusOk + '66'
                          : colors.textMuted + '33',
                      },
                    ]}
                  />
                </View>
              )}
              <Pressable
                style={fullStyles.stepColumn}
                onLayout={(event) => onColumnLayout(i, event)}
                accessibilityLabel={step.name === activity?.nodeId ? activity.label : step.name}
                onPress={
                  onStepPress
                    ? () =>
                        onStepPress(
                          ownerName,
                          steps.findIndex((owner) => owner.name === ownerName),
                        )
                    : undefined
                }
              >
                <View
                  style={[
                    fullStyles.dot,
                    { backgroundColor: color },
                    (vis === 'pending' || vis === 'skipped') && fullStyles.dotPending,
                    vis === 'running' && fullStyles.dotRunning,
                  ]}
                >
                  {vis === 'running' ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={fullStyles.dotIcon}>{stepDotIcon(vis)}</Text>
                  )}
                </View>
                <Text
                  style={[
                    fullStyles.stepName,
                    { color: vis === 'pending' || vis === 'skipped' ? colors.textMuted : color },
                  ]}
                  numberOfLines={1}
                >
                  {step.name === activity?.nodeId ? activity.nodeLabel : shortName(step.name)}
                </Text>
                {stepDuration(step, nowMs) ? (
                  <Text style={[fullStyles.duration, vis === 'running' && { color: '#3b82f6' }]}>
                    {stepDuration(step, nowMs)}
                  </Text>
                ) : null}
              </Pressable>
            </React.Fragment>
          );
        })}
      </ScrollView>
      <RunChecklistProgress run={run} progress={taskProgress} />
      <RunCIWatchStatus run={run} />
    </View>
  );
}

function stepDotIcon(status: RunStepDisplayStatus): string {
  if (status === 'done') return '✓';
  if (status === 'running') return '▸';
  if (status === 'failed') return '✗';
  if (status === 'blocked') return '!';
  return '';
}

const MINI_SEGMENT_WIDTH = 14;
const MINI_SEGMENT_HEIGHT = 4;

const miniStyles = StyleSheet.create({
  container: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  bars: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 2,
  },
  segment: {
    borderRadius: 2,
    height: MINI_SEGMENT_HEIGHT,
    width: MINI_SEGMENT_WIDTH,
  },
  segmentPending: {
    opacity: 0.3,
  },
  segmentDone: {
    opacity: 0.85,
  },
  label: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  summary: {
    flex: 1,
    minWidth: 0,
  },
  detail: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 15,
    marginTop: 2,
  },
});

const DOT_SIZE = 22;
const FLOATING_BUTTON_WIDTH = 72;

const fullStyles = StyleSheet.create({
  scrollContent: {
    alignItems: 'flex-start',
    paddingLeft: spacing.sm,
    // The last step scrolls clear of the floating button.
    paddingRight: FLOATING_BUTTON_WIDTH,
    paddingVertical: spacing.md,
  },
  connectorWrap: {
    height: DOT_SIZE,
    justifyContent: 'center',
    width: 12,
  },
  connector: {
    height: 2,
    width: 12,
  },
  stepColumn: {
    alignItems: 'center',
    minWidth: 42,
    paddingHorizontal: spacing.xs,
  },
  dot: {
    alignItems: 'center',
    borderRadius: DOT_SIZE / 2,
    height: DOT_SIZE,
    justifyContent: 'center',
    width: DOT_SIZE,
  },
  dotPending: {
    backgroundColor: 'transparent',
    borderColor: colors.textMuted + '55',
    borderWidth: 1.5,
  },
  dotRunning: {
    borderColor: '#3b82f6',
    borderWidth: 2,
    shadowColor: '#3b82f6',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.5,
    shadowRadius: 4,
  },
  dotIcon: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '900',
  },
  stepName: {
    fontSize: 9,
    fontWeight: '800',
    marginTop: 3,
    textTransform: 'uppercase',
  },
  duration: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: 8,
    fontWeight: '700',
    marginTop: 1,
  },
});
