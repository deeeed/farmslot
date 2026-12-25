import { type ReactNode, useMemo, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  Methods,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  type NativeSessionWorkArtifactRef,
  type NativeSessionWorkAsk,
  type NativeSessionWorkDetail,
  type NativeSessionWorkReadResult,
  sessionWorkLinkItems,
  type WorkbenchEntityDetail,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { formatBytes } from '@farmslot/protocol/format';
import {
  NATIVE_SESSION_LOG_COST,
  WORK_DROPS_NOTE,
  workAskOutcome,
  type WorkFact,
  type WorkPick,
  workProofView,
  workReadParams,
  workStepCards,
  workTelemetry,
  type WorkTone,
} from '@farmslot/protocol/native-session-models';

import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { colors, fonts, radii, spacing } from '../../../lib/theme';

import { LinkedWork, useOpenLinkedWork } from './NativeLinkedWork';

export const TONE_COLOR: Readonly<Record<WorkTone, string>> = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  accent: colors.accentHover,
  muted: colors.textMuted,
};

export interface WorkInspectorTabProps {
  session: NativeSessionInfo;
  work: NativeSessionObservableWork;
  /** Set when `work` is a past unit, which only a read that names it returns. */
  pick?: WorkPick;
  detail?: NativeSessionWorkDetail;
  links?: WorkbenchEntityDetail;
  analytics?: NativeSessionAnalytics | null;
  activeToolName?: string;
  now: number;
  onClose: () => void;
  onRollOver?: () => void;
}

export function Pill({ label, tone, testID }: { label: string; tone: WorkTone; testID?: string }) {
  const color = TONE_COLOR[tone];
  return (
    <Text testID={testID} style={[styles.pill, { borderColor: color, color }]}>
      {label}
    </Text>
  );
}

export function Card({
  title,
  testID,
  children,
}: {
  title: string;
  testID?: string;
  children: ReactNode;
}) {
  return (
    <View testID={testID} style={styles.card}>
      <Text style={styles.heading}>{title}</Text>
      {children}
    </View>
  );
}

export function Fact({ label, value, tone = 'muted' }: Partial<WorkFact> & { label: string }) {
  return (
    <View style={styles.fact}>
      <Text style={styles.factLabel}>{label}</Text>
      <Text style={[styles.muted, { color: TONE_COLOR[tone] }]}>{value}</Text>
    </View>
  );
}

const Facts = ({ rows }: { rows: readonly WorkFact[] }) =>
  rows.map((row) => <Fact key={row.label} {...row} />);

const clock = (iso: string | undefined, missing: string) =>
  iso ? new Date(iso).toLocaleString() : missing;

export function StepsTab({ work, detail, now }: WorkInspectorTabProps) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const cards = workStepCards(work, detail, now);
  const toggle = (id: string) => {
    const next = new Set(open);
    if (!next.delete(id)) next.add(id);
    setOpen(next);
  };
  if (!cards.length)
    return (
      <Text testID="companion-work-steps-unnamed" style={styles.muted}>
        {work.total ? 'This unit counts its steps without naming them.' : 'This unit has no plan.'}
      </Text>
    );
  return cards.map((step) => {
    const expanded = step.expandable && open.has(step.id);
    return (
      <View key={step.id} style={styles.card}>
        <Pressable
          testID={`companion-work-step-${step.id}`}
          accessibilityRole={step.expandable ? 'button' : undefined}
          accessibilityLabel={`${step.title}: ${step.caption}`}
          accessibilityState={step.expandable ? { expanded } : undefined}
          disabled={!step.expandable}
          style={styles.stepHead}
          onPress={() => toggle(step.id)}
        >
          <Text style={[styles.mark, { color: TONE_COLOR[step.tone] }]}>{step.mark}</Text>
          <View style={styles.grow}>
            <Text style={[styles.text, step.status === 'in_progress' && styles.strong]}>
              {step.title}
            </Text>
            <Text style={styles.muted}>{step.caption}</Text>
          </View>
          <Text style={styles.muted}>{step.duration}</Text>
        </Pressable>
        {expanded ? (
          <View testID={`companion-work-step-detail-${step.id}`} style={styles.stepBody}>
            {step.note ? <Text style={styles.text}>{step.note}</Text> : null}
            {step.window ? (
              <Text style={styles.muted}>
                {clock(step.window.startedAt, 'Start not recorded')} –{' '}
                {clock(step.window.finishedAt, 'now')}
              </Text>
            ) : null}
            {step.evidence.map((line) => (
              <Text key={line} style={styles.text}>
                {line}
              </Text>
            ))}
            {step.files.map((file) => (
              <Text key={file} style={styles.mono}>
                {file}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    );
  });
}

function ArtifactPreview({
  session,
  work,
  pick,
  sha256,
}: WorkInspectorTabProps & { sha256: string }) {
  const { sessionId, executionNodeId, revision, unitId } = workReadParams(session, work, { pick });
  const query = useMemo(
    () =>
      resourceQuery<NativeSessionWorkReadResult>(Methods.NATIVE_SESSION_WORK_READ, {
        sessionId,
        executionNodeId,
        revision,
        artifact: sha256,
        unitId,
      }),
    [executionNodeId, revision, sessionId, sha256, unitId],
  );
  const { data, error } = useResourceQuery(query);
  // Named by its digest, so the preview stays right while the next revision loads.
  const [held, setHeld] = useState(data?.artifact);
  if (data?.artifact && data.artifact !== held) setHeld(data.artifact);
  const artifact = data?.artifact ?? held;
  if (error && !artifact)
    return <Text style={[styles.text, { color: TONE_COLOR.fail }]}>{error.message}</Text>;
  if (!artifact) return <Text style={styles.muted}>Loading…</Text>;
  if (artifact.kind === 'binary')
    return <Text style={styles.muted}>No preview for this kind or size of file.</Text>;
  if (artifact.kind === 'image')
    return (
      <Image
        accessibilityLabel={artifact.name}
        resizeMode="contain"
        source={{ uri: `data:${artifact.mediaType};base64,${artifact.base64}` }}
        style={styles.image}
      />
    );
  return (
    <>
      <Text selectable style={[styles.mono, styles.code]}>
        {artifact.text || '(empty)'}
      </Text>
      {artifact.truncated ? <Text style={styles.muted}>Cut to 64 KB.</Text> : null}
    </>
  );
}

/** Drops say what a session attached, so they never stand among what the node checked. */
function AttachedDrops({ session, links, onClose }: WorkInspectorTabProps) {
  const { open, error } = useOpenLinkedWork(onClose);
  const items = sessionWorkLinkItems(links?.workLinks ?? session.workLinks).filter(
    ({ kind }) => kind === 'drop',
  );
  if (!items.length) return null;
  return (
    <Card title={`Attached Drops (${items.length})`} testID="companion-work-drops">
      <Text style={styles.muted}>{WORK_DROPS_NOTE}</Text>
      {error ? <Text style={[styles.text, { color: TONE_COLOR.fail }]}>{error}</Text> : null}
      <LinkedWork items={items}>
        {(drops) =>
          drops.map((item) => (
            <Pressable
              key={item.id}
              testID={`companion-work-drop-${item.id}`}
              accessibilityRole="link"
              style={styles.action}
              onPress={() => open(item)}
            >
              <Text style={[styles.link, styles.grow]}>{item.label}</Text>
              <Text style={styles.muted}>{[item.badge, item.age].filter(Boolean).join(' · ')}</Text>
            </Pressable>
          ))
        }
      </LinkedWork>
    </Card>
  );
}

export function ProofsTab(props: WorkInspectorTabProps) {
  return (
    <>
      <NodeProof {...props} />
      <AttachedDrops {...props} />
    </>
  );
}

function NodeProof(props: WorkInspectorTabProps) {
  const { work, detail, session, links } = props;
  const [open, setOpen] = useState<string>();
  const proof = detail?.proof;
  if (!proof)
    return (
      <Text testID="companion-work-no-proof" style={styles.muted}>
        {work.freshness
          ? 'The evidence is not read yet.'
          : (links?.workLinks ?? session.workLinks)?.dropIds.length
            ? 'Nothing checked by the node yet.'
            : 'No proof yet.'}
      </Text>
    );
  const { binding, nodeChecks, reported, reasons } = workProofView(work, detail, proof);
  const { run } = proof;
  const renderArtifact = (ref: NativeSessionWorkArtifactRef) => {
    const expanded = open === ref.sha256;
    return (
      <View key={ref.sha256} style={styles.stack}>
        <Pressable
          testID={`companion-work-artifact-${ref.name}`}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          style={styles.action}
          onPress={() => setOpen(expanded ? undefined : ref.sha256)}
        >
          <Text style={[styles.mono, styles.grow]}>{ref.name}</Text>
          <Text style={styles.muted}>
            {formatBytes(ref.bytes)} · {expanded ? 'Close' : 'Open'}
          </Text>
        </Pressable>
        {expanded ? <ArtifactPreview {...props} sha256={ref.sha256} /> : null}
      </View>
    );
  };
  return (
    <>
      <View testID="companion-work-binding" style={styles.card}>
        <Text style={[styles.strong, { color: TONE_COLOR[binding.tone] }]}>{binding.title}</Text>
        <Text style={styles.text}>{binding.text}</Text>
        {reasons.map((reason) => (
          <Text key={reason} style={styles.muted}>
            {reason}
          </Text>
        ))}
      </View>
      {nodeChecks.length ? (
        <Card title="Checked by this node">
          <Facts rows={nodeChecks} />
        </Card>
      ) : null}
      {reported.length ? (
        <Card title="Reported by the agent">
          <Facts rows={reported} />
        </Card>
      ) : null}
      {run ? (
        <Card title="Command and evidence">
          <Text selectable style={[styles.mono, styles.code]}>
            {run.command}
          </Text>
          {[run.log, ...run.attachments].map(renderArtifact)}
        </Card>
      ) : null}
    </>
  );
}

export function AskOptions({ ask: { options, chosen } }: { ask: NativeSessionWorkAsk }) {
  if (!options.length) return null;
  return (
    <View style={styles.row}>
      {options.map(({ key, label }) => (
        <Pill key={key} label={label} tone={key === chosen ? 'ok' : 'muted'} />
      ))}
    </View>
  );
}

export function HealthTab({ detail, onRollOver, ...input }: WorkInspectorTabProps) {
  const { tiles, journal } = workTelemetry(input);
  const asks = detail?.asks ?? [];
  return (
    <>
      <View testID="companion-work-telemetry" style={styles.row}>
        {tiles.map(({ label, value }) => (
          <View key={label} style={[styles.card, styles.tile]}>
            <Text style={styles.muted}>{label}</Text>
            <Text style={[styles.text, styles.strong]}>{value}</Text>
          </View>
        ))}
      </View>
      {journal ? (
        <Card title="Session log">
          <Text style={[styles.text, journal.large && { color: TONE_COLOR.warn }]}>
            {journal.label}
          </Text>
          {journal.large ? <Text style={styles.muted}>{NATIVE_SESSION_LOG_COST}</Text> : null}
          {journal.large && onRollOver ? (
            <Pressable
              testID="companion-work-roll-over"
              accessibilityRole="button"
              style={styles.action}
              onPress={onRollOver}
            >
              <Text style={styles.link}>Replace session</Text>
            </Pressable>
          ) : null}
        </Card>
      ) : null}
      <Card title="Decisions" testID="companion-work-asks">
        {asks.length ? (
          [...asks].reverse().map((ask) => (
            <View key={ask.id} style={styles.stack}>
              <Text style={styles.text}>{ask.prompt}</Text>
              <AskOptions ask={ask} />
              <Text style={[styles.muted, ask.status === 'open' && { color: TONE_COLOR.warn }]}>
                {workAskOutcome(ask)}
              </Text>
            </View>
          ))
        ) : (
          <Text style={styles.muted}>No question was asked.</Text>
        )}
      </Card>
    </>
  );
}

export const workInspectorStyles = StyleSheet.create({
  row: { alignItems: 'center', flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  stack: { gap: spacing.xs },
  grow: { flex: 1 },
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.xs,
    padding: spacing.md,
  },
  heading: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  text: { color: colors.textPrimary, fontSize: fonts.sizeSm },
  strong: { fontWeight: '700' },
  muted: { color: colors.textMuted, fontSize: fonts.sizeXs },
  mono: { color: colors.textPrimary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  code: { backgroundColor: colors.bgSurface, borderRadius: radii.sm, padding: spacing.sm },
  link: { color: colors.accentHover, fontSize: fonts.sizeSm },
  pill: {
    borderRadius: radii.sm,
    borderWidth: 1,
    fontFamily: fonts.mono,
    fontSize: 10,
    fontWeight: '600',
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  fact: { flexDirection: 'row', gap: spacing.sm },
  factLabel: { color: colors.textPrimary, flex: 1, fontSize: fonts.sizeXs },
  stepHead: { alignItems: 'flex-start', flexDirection: 'row', gap: spacing.sm, minHeight: 36 },
  stepBody: { gap: spacing.sm, paddingLeft: 24 },
  mark: { fontSize: fonts.sizeSm, textAlign: 'center', width: 16 },
  action: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm, minHeight: 44 },
  image: { height: 240, width: '100%' },
  tile: { flexGrow: 1, minWidth: '30%' },
});
const styles = workInspectorStyles;
