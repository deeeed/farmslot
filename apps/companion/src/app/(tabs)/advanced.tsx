import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { GestureProofSurface } from '../../components/GestureProofSurface';
import { withViewState } from '../../components/view-state';
import { useShownMarker } from '../../hooks/useShownMarker';
import { baseStyles, colors, fonts, radii, spacing } from '../../lib/theme';
import { useFeatureFlagsStore } from '../../store/feature-flags';

type AdvancedRoute = {
  testID: string;
  title: string;
  subtitle: string;
  icon: keyof typeof Ionicons.glyphMap;
  pathname:
    | '/(tabs)/fleet'
    | '/(tabs)/prs'
    | '/(tabs)/inbox'
    | '/(tabs)/copilot'
    | '/devices'
    | '/drops'
    | '/analytics'
    | '/evals';
};

const ADVANCED_ROUTES: AdvancedRoute[] = [
  {
    testID: 'companion-advanced-drops',
    title: 'Drops',
    subtitle: 'Live HTML boards, artifacts, links, and snippets sent with farmslot drop.',
    icon: 'albums-outline',
    pathname: '/drops',
  },
  {
    testID: 'companion-advanced-fleet',
    title: 'Fleet',
    subtitle: 'Raw slot grid, lifecycle state, and slot-level drilldowns.',
    icon: 'grid-outline',
    pathname: '/(tabs)/fleet',
  },
  {
    testID: 'companion-advanced-devices',
    title: 'Devices',
    subtitle: 'Simulators, emulators and phones on every host: leases, live view and control.',
    icon: 'phone-portrait-outline',
    pathname: '/devices',
  },
  {
    testID: 'companion-advanced-analytics',
    title: 'Usage & cost',
    subtitle: 'Spend, tokens and billing split, plus pipeline bottlenecks and failures.',
    icon: 'stats-chart-outline',
    pathname: '/analytics',
  },
  {
    testID: 'companion-advanced-evals',
    title: 'Evals',
    subtitle: 'Launch saved datasets, follow live trials and compare scorecards.',
    icon: 'flask-outline',
    pathname: '/evals',
  },
  {
    testID: 'companion-advanced-prs',
    title: 'PR dashboard',
    subtitle: 'Full pull request list, CI, reviews, and bot status.',
    icon: 'git-pull-request-outline',
    pathname: '/(tabs)/prs',
  },
  {
    testID: 'companion-advanced-inbox',
    title: 'Decision inbox',
    subtitle: 'All pending ready, review, and retrospective gates with filters.',
    icon: 'mail-outline',
    pathname: '/(tabs)/inbox',
  },
  {
    testID: 'companion-advanced-copilot',
    title: 'Co-Pilot',
    subtitle: 'Open the persistent operator agent terminal.',
    icon: 'terminal-outline',
    pathname: '/(tabs)/copilot',
  },
];

function AdvancedScreen() {
  useShownMarker('companion-screen-advanced');
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const dropsEnabled = useFeatureFlagsStore((s) => s.flags.drops);
  const copilotEnabled = useFeatureFlagsStore((s) => s.flags.copilot);
  const visibleRoutes = ADVANCED_ROUTES.filter((route) => {
    if (route.pathname === '/drops') return dropsEnabled;
    if (route.pathname === '/(tabs)/copilot') return copilotEnabled;
    return true;
  });
  return (
    <ScrollView
      testID="companion-screen-advanced"
      collapsable={false}
      style={baseStyles.container}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxxl }]}
    >
      <View style={styles.heroCard}>
        <Text style={styles.title}>Advanced</Text>
        <Text style={styles.subtitle}>Plan, fleet, PRs, decisions, and diagnostics.</Text>
        <View style={styles.heroActions}>
          <Pressable
            testID="companion-advanced-plan"
            style={styles.primaryAction}
            onPress={() => router.push('/(tabs)/plan')}
          >
            <Ionicons name="layers-outline" size={20} color={colors.bgBase} />
            <Text style={styles.primaryActionText}>Plan</Text>
          </Pressable>
          <Pressable
            testID="companion-create-backlog"
            style={styles.secondaryAction}
            onPress={() => router.push('/backlog/create')}
          >
            <Ionicons name="add-circle-outline" size={20} color={colors.accent} />
            <Text style={styles.secondaryActionText}>New item</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.routeList}>
        {visibleRoutes.map((route) => (
          <Pressable
            key={route.pathname}
            testID={route.testID}
            style={styles.routeCard}
            onPress={() => router.push({ pathname: route.pathname })}
          >
            <View style={styles.iconBadge}>
              <Ionicons name={route.icon} size={22} color={colors.accent} />
            </View>
            <View style={styles.routeText}>
              <Text style={styles.routeTitle}>{route.title}</Text>
              <Text style={styles.routeSubtitle}>{route.subtitle}</Text>
            </View>
            <Ionicons name="chevron-forward" size={20} color={colors.textMuted} />
          </Pressable>
        ))}
      </View>
      <GestureProofSurface />
      <View
        testID="companion-screen-advanced-end"
        accessible
        collapsable={false}
        accessibilityLabel="End of Advanced"
        style={styles.captureEndMarker}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  content: {
    padding: spacing.xl,
    gap: spacing.xl,
  },
  heroCard: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    padding: spacing.xl,
    gap: spacing.md,
  },
  title: {
    color: colors.textPrimary,
    fontSize: 24,
    fontWeight: '800',
    lineHeight: 30,
  },
  subtitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeMd,
    lineHeight: 21,
  },
  heroActions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  primaryAction: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  primaryActionText: {
    color: colors.bgBase,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  secondaryAction: {
    alignItems: 'center',
    borderColor: colors.accent,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  secondaryActionText: { color: colors.accent, fontSize: fonts.sizeMd, fontWeight: '800' },
  routeList: {
    gap: spacing.lg,
  },
  routeCard: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.lg,
    padding: spacing.xl,
  },
  iconBadge: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderRadius: 999,
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  routeText: {
    flex: 1,
    gap: spacing.sm,
  },
  routeTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '800',
  },
  routeSubtitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
});

export default withViewState(AdvancedScreen);
