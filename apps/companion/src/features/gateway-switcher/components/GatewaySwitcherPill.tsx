import { useRouter } from 'expo-router';
import React, { useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { triggerSelectionHaptic } from '../../../lib/haptics';
import { colors } from '../../../lib/theme';
import type { SettingsStatusTone } from '../../settings/settings-summary-model';
import { gatewaySwitcherStyles as styles } from '../styles/gateway-switcher.styles';
import { useCurrentGateway } from '../use-gateway-switcher-controller';

import { GatewaySwitcherSheet } from './GatewaySwitcherSheet';

const TONE_COLORS = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  muted: colors.textMuted,
} satisfies Record<SettingsStatusTone, string>;

/** The gateway in use and its connection, in every tab's header. A tap offers the others. */
export function GatewaySwitcherPill() {
  const router = useRouter();
  const { name, label, tone } = useCurrentGateway();
  // Mounted from the first opening until it has slid out, so idle headers hold no sheet.
  const [sheet, setSheet] = useState<'none' | 'open' | 'closing'>('none');
  const managing = useRef(false);
  const close = () => setSheet('closing');
  return (
    <>
      <Pressable
        testID="gateway-switcher-pill"
        accessibilityRole="button"
        accessibilityLabel={`Gateway ${name}, ${label}`}
        accessibilityHint="Switches to another gateway"
        hitSlop={8}
        style={styles.pill}
        onPress={() => {
          triggerSelectionHaptic();
          managing.current = false;
          setSheet('open');
        }}
      >
        <View style={[styles.dot, { backgroundColor: TONE_COLORS[tone] }]} />
        <Text style={styles.pillText} numberOfLines={1}>
          {name}
        </Text>
      </Pressable>
      {sheet === 'none' ? null : (
        <GatewaySwitcherSheet
          visible={sheet === 'open'}
          onClose={close}
          onManage={() => {
            managing.current = true;
            close();
          }}
          onDismiss={() => {
            setSheet('none');
            // iOS refuses the Settings sheet while this one is still up.
            if (managing.current)
              router.push({ pathname: '/(tabs)/settings', params: { sheet: 'gateway' } });
          }}
        />
      )}
    </>
  );
}
