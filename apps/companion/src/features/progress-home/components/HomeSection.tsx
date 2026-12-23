import React from 'react';
import { Text, View } from 'react-native';

import { homeStyles as styles } from '../styles/progress-home.styles';

export function HomeSection({
  title,
  count,
  testID,
  children,
}: {
  title: string;
  /** Absent until its list was read. */
  count?: number;
  testID: string;
  children: React.ReactNode;
}) {
  return (
    <View testID={testID} style={styles.section}>
      <View style={styles.sectionHead}>
        <Text accessibilityRole="header" style={styles.sectionTitle}>
          {title}
        </Text>
        {count === undefined ? null : <Text style={styles.count}>{count}</Text>}
      </View>
      {children}
    </View>
  );
}
