import React from 'react';
import { Pressable, Text } from 'react-native';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { gatewaySwitcherStyles as styles } from '../styles/gateway-switcher.styles';
import { useGatewaySwitcherController } from '../use-gateway-switcher-controller';

/** The saved gateways: one tap checks a gateway, then switches to it. */
export function GatewaySwitcherSheet({
  visible,
  onClose,
  onManage,
  onDismiss,
}: {
  visible: boolean;
  onClose: () => void;
  onManage: () => void;
  onDismiss: () => void;
}) {
  const { rows, switching, select } = useGatewaySwitcherController(visible, onClose);
  return (
    <BottomSheet
      visible={visible}
      presentation="modal"
      testID="gateway-switcher-sheet"
      accessibilityLabel="Switch gateway"
      onClose={onClose}
      onDismiss={onDismiss}
      header={
        <BottomSheetHeader
          title="Switch gateway"
          onClose={onClose}
          closeTestID="gateway-switcher-close"
        />
      }
    >
      <BottomSheetScrollView contentContainerStyle={styles.body}>
        {rows.map(({ profile, current, check }) => (
          <Pressable
            key={profile.id}
            testID={`gateway-switcher-profile-${profile.id}`}
            accessibilityRole="radio"
            accessibilityLabel={`${profile.name}. ${profile.url}`}
            accessibilityState={{ checked: current, disabled: switching }}
            disabled={switching}
            style={[
              styles.row,
              current && styles.rowCurrent,
              switching && check?.status !== 'testing' && styles.rowDisabled,
            ]}
            onPress={() => (current ? onClose() : void select(profile))}
          >
            <Text style={styles.name} numberOfLines={1}>
              {profile.name}
            </Text>
            <Text
              style={check?.status === 'failed' ? styles.failed : styles.detail}
              numberOfLines={2}
            >
              {!current && check ? check.message : profile.url}
            </Text>
          </Pressable>
        ))}
        <Pressable
          testID="gateway-switcher-manage"
          accessibilityRole="button"
          disabled={switching}
          style={styles.manage}
          onPress={onManage}
        >
          <Text style={styles.manageText}>Manage gateways</Text>
        </Pressable>
      </BottomSheetScrollView>
    </BottomSheet>
  );
}
