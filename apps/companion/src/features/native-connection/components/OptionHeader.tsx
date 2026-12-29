import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { connectionStyles as styles } from '../styles/native-connection.styles';

/** Icon, title and one-line hint that open each connection option. */
export function OptionHeader({
  icon,
  title,
  hint,
  trailing,
}: {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  title: string;
  hint: string;
  trailing?: React.ReactNode;
}) {
  return (
    <View style={styles.optionHeader}>
      <View style={styles.optionIcon}>
        <Ionicons name={icon} size={20} color={colors.textAccent} />
      </View>
      <View style={styles.optionCopy}>
        <Text style={styles.cardTitle}>{title}</Text>
        <Text style={styles.muted}>{hint}</Text>
      </View>
      {trailing}
    </View>
  );
}
