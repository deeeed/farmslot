import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { connectionStyles as styles } from '../styles/native-connection.styles';
import type { useNativeConnectionController } from '../use-native-connection-controller';

type ViewModel = ReturnType<typeof useNativeConnectionController>['viewModel'];

export function SavedGateways({ vm, onSelect }: { vm: ViewModel; onSelect: (id: string) => void }) {
  if (vm.profiles.length === 0) return null;
  return (
    <>
      <Text accessibilityRole="header" style={styles.title}>
        Saved gateways
      </Text>
      {vm.profiles.map((profile, index) => {
        const selected = profile.id === vm.activeProfileId;
        return (
          <Pressable
            key={profile.id}
            testID={`companion-native-profile-${index}`}
            accessibilityRole="button"
            accessibilityState={{ selected, disabled: vm.busy }}
            style={[styles.card, styles.savedCard, selected && styles.savedCardActive]}
            disabled={vm.busy}
            onPress={() => onSelect(profile.id)}
          >
            <View style={styles.grow}>
              <Text style={styles.cardTitle}>{profile.name}</Text>
              <Text style={styles.muted}>{profile.url}</Text>
            </View>
            {selected ? (
              <Ionicons name="checkmark-circle" size={20} color={colors.accentHover} />
            ) : null}
          </Pressable>
        );
      })}
    </>
  );
}
