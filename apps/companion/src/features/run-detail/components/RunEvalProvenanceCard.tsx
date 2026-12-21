import { useRouter } from 'expo-router';
import { useMemo } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';

import {
  type EvalEligibilityTone,
  type EvalReferenceLink,
  evalRunProvenanceView,
  type EvalTrialResultGetResult,
  Methods,
  type Run,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { toast } from '../../../lib/feedback';
import { readErrorMessage } from '../../../lib/resource-read-status';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { heldConnectionCurrent } from '../../../store/held-connection';

const TONE_COLORS: Record<EvalEligibilityTone, string> = {
  pending: colors.textMuted,
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
};

function openUrl(url: string): void {
  Linking.openURL(url).catch((cause: unknown) =>
    toast.error(`Could not open the link: ${cause instanceof Error ? cause.message : cause}`),
  );
}

/** Run Detail's operator-only eval reference; reads the trial result only for linked eval runs. */
export function RunEvalProvenanceCard({ run }: { run: Run }) {
  const router = useRouter();
  const trialRunId = run.engineState?.evalExperiment ? run.id : null;
  const query = useMemo(
    () =>
      trialRunId
        ? resourceQuery<EvalTrialResultGetResult>(Methods.EVAL_TRIAL_RESULT_GET, {
            runId: trialRunId,
          })
        : undefined,
    [trialRunId],
  );
  const observation = useResourceQuery(query);
  const view = useMemo(() => evalRunProvenanceView(run, observation.data), [run, observation.data]);
  if (!view) return null;

  const { reference, eligibility } = view;
  const link = reference?.link;
  const readError =
    query && !observation.data ? readErrorMessage(observation, heldConnectionCurrent()) : undefined;
  const openReference = (target: EvalReferenceLink) =>
    target.kind === 'run'
      ? router.push({ pathname: '/run/[id]', params: { id: target.runId } })
      : openUrl(target.url);
  return (
    <View style={styles.card} testID="companion-run-eval-provenance">
      <View style={styles.row}>
        <Text style={styles.title}>Eval reference</Text>
        {eligibility ? (
          <Text
            testID="companion-eval-eligibility"
            style={[styles.badge, { color: TONE_COLORS[eligibility.tone] }]}
          >
            {eligibility.status}
          </Text>
        ) : null}
      </View>
      {reference ? (
        <Text
          testID="companion-eval-reference"
          accessibilityRole={link ? 'link' : undefined}
          onPress={link ? () => openReference(link) : undefined}
          style={styles.value}
        >
          <Text style={styles.muted}>{reference.kindLabel} </Text>
          <Text style={link ? styles.link : null}>{reference.label}</Text>
          {reference.title ? ` ${reference.title}` : ''}
        </Text>
      ) : view.hasTrial && !readError ? (
        <Text style={styles.muted}>Loading reference…</Text>
      ) : null}
      {view.tickets.map(({ ref, url }) => (
        <Text
          key={ref}
          accessibilityRole={url ? 'link' : undefined}
          onPress={url ? () => openUrl(url) : undefined}
          style={url ? styles.link : styles.value}
        >
          {ref}
        </Text>
      ))}
      <View style={styles.facts}>
        {view.facts.map(({ id, label, value, warn }) => (
          <Text key={id} testID={`companion-eval-fact-${id}`} style={styles.value}>
            <Text style={styles.muted}>{label} </Text>
            <Text style={warn ? styles.warn : null}>{value}</Text>
          </Text>
        ))}
      </View>
      {readError ? (
        <Text testID="companion-eval-provenance-error" style={styles.warn}>
          Eval result unavailable: {readError}
        </Text>
      ) : null}
      {eligibility?.reason ? <Text style={styles.muted}>{eligibility.reason}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgSurface,
    borderRadius: radii.lg,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  row: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  title: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '900' },
  badge: { fontSize: fonts.sizeXs, fontWeight: '800' },
  facts: { columnGap: spacing.lg, flexDirection: 'row', flexWrap: 'wrap', rowGap: spacing.xs },
  value: { color: colors.textPrimary, fontSize: fonts.sizeSm },
  muted: { color: colors.textMuted, fontSize: fonts.sizeXs },
  link: { color: colors.accent, fontSize: fonts.sizeSm },
  warn: { color: colors.statusWarn, fontSize: fonts.sizeSm },
});
