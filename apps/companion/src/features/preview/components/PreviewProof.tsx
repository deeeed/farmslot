import { Ionicons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { PREVIEW_MACHINES, PREVIEW_PROOF } from '../preview-fixtures';
import { toggled } from '../preview-model';
import { previewStyles as styles } from '../styles/preview.styles';

export function PreviewProof() {
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set([PREVIEW_PROOF.criteria[0].id]),
  );
  return (
    <>
      <Text accessibilityRole="header" style={styles.section}>
        Proof
      </Text>
      <View testID="companion-preview-criteria" style={styles.card}>
        <View style={styles.spread}>
          <Text style={[styles.cardTitle, styles.grow]}>{PREVIEW_PROOF.title}</Text>
          <View style={styles.verified}>
            <Text style={styles.verifiedText}>
              {PREVIEW_PROOF.criteria.length} of {PREVIEW_PROOF.criteria.length} verified
            </Text>
          </View>
        </View>
        {PREVIEW_PROOF.criteria.map((criterion) => {
          const expanded = open.has(criterion.id);
          return (
            <Pressable
              key={criterion.id}
              testID={`companion-preview-criterion-${criterion.id}`}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              style={styles.criterion}
              onPress={() => setOpen((current) => toggled(current, criterion.id))}
            >
              <Ionicons name="checkmark-circle" size={18} color={colors.statusOk} />
              <View style={styles.grow}>
                <Text style={styles.criterionTitle}>{criterion.title}</Text>
                {expanded ? <Text style={styles.muted}>{criterion.evidence}</Text> : null}
              </View>
              <Ionicons
                name={expanded ? 'chevron-up' : 'chevron-down'}
                size={16}
                color={colors.textMuted}
              />
            </Pressable>
          );
        })}
      </View>

      <Text accessibilityRole="header" style={styles.section}>
        Your machines
      </Text>
      {PREVIEW_MACHINES.map((machine) => (
        <View key={machine.name} style={styles.card}>
          <View style={styles.spread}>
            <Text style={[styles.cardTitle, styles.grow]}>{machine.name}</Text>
            <Text style={styles.muted}>{machine.detail} · Online</Text>
          </View>
          {machine.slots.map((slot) => {
            const working = slot.state === 'Working';
            return (
              <View key={slot.name} style={styles.slot}>
                <View
                  style={[
                    styles.slotDot,
                    { backgroundColor: working ? colors.lifecycleWorking : colors.statusOk },
                  ]}
                />
                <Text style={styles.slotName}>{slot.name}</Text>
                <Text style={[styles.muted, styles.grow]}>{slot.project}</Text>
                <Text style={styles.muted}>{slot.state}</Text>
              </View>
            );
          })}
        </View>
      ))}
      <Text style={styles.note}>Preview only, connect a gateway to see your own machines.</Text>
    </>
  );
}
