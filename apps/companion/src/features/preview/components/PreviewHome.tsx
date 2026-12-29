import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import {
  PREVIEW_DECISION,
  PREVIEW_IDEA,
  PREVIEW_RUN,
  type PreviewDecisionOption,
} from '../preview-fixtures';
import { previewDecisionOutcome } from '../preview-model';
import { previewStyles as styles } from '../styles/preview.styles';

import { PreviewSteps } from './PreviewSteps';

export function PreviewHome({
  choice,
  onChoose,
  onOpenChat,
}: {
  choice: PreviewDecisionOption | null;
  onChoose: (choice: PreviewDecisionOption) => void;
  onOpenChat: () => void;
}) {
  const outcome = previewDecisionOutcome(choice);
  return (
    <>
      <Text accessibilityRole="header" style={styles.section}>
        Needs you
      </Text>
      <View testID="companion-preview-decision" style={[styles.card, styles.cardAttention]}>
        <Text style={styles.eyebrow}>{PREVIEW_DECISION.project}</Text>
        <Text style={styles.cardTitle}>{PREVIEW_DECISION.title}</Text>
        <Text style={styles.body}>{PREVIEW_DECISION.summary}</Text>
        <View accessibilityRole="radiogroup" style={styles.options}>
          {PREVIEW_DECISION.options.map((option) => {
            const checked = option.id === choice;
            return (
              <Pressable
                key={option.id}
                testID={`companion-preview-option-${option.id}`}
                accessibilityRole="radio"
                accessibilityLabel={option.label}
                accessibilityState={{ checked }}
                style={[styles.option, checked && styles.optionChecked]}
                onPress={() => onChoose(option.id)}
              >
                <Ionicons
                  name={checked ? 'radio-button-on' : 'radio-button-off'}
                  size={18}
                  color={checked ? colors.accentHover : colors.textMuted}
                />
                <Text style={styles.optionText}>{option.label}</Text>
              </Pressable>
            );
          })}
        </View>
        {outcome ? (
          <Text
            testID="companion-preview-outcome"
            accessibilityLiveRegion="polite"
            style={styles.body}
          >
            {outcome}
          </Text>
        ) : null}
        <Pressable
          testID="companion-preview-open-chat"
          accessibilityRole="button"
          style={styles.linkButton}
          onPress={onOpenChat}
        >
          <Ionicons name="chatbubble-ellipses-outline" size={18} color={colors.accentHover} />
          <Text style={styles.linkButtonText}>Read the conversation</Text>
        </Pressable>
        <Text style={styles.note}>Preview only, connect a gateway to act on live runs.</Text>
      </View>

      <Text accessibilityRole="header" style={styles.section}>
        Running now
      </Text>
      <View testID="companion-preview-run" style={styles.card}>
        <View style={styles.spread}>
          <Text style={styles.eyebrow}>{PREVIEW_RUN.project}</Text>
          <Text style={styles.muted}>
            {PREVIEW_RUN.machine} · {PREVIEW_RUN.elapsed}
          </Text>
        </View>
        <Text style={styles.cardTitle}>{PREVIEW_RUN.title}</Text>
        <PreviewSteps steps={PREVIEW_RUN.steps} />
      </View>

      <Text accessibilityRole="header" style={styles.section}>
        Ideas
      </Text>
      <View style={[styles.card, styles.ideaCard]}>
        <Ionicons name="bulb-outline" size={20} color={colors.statusWarn} />
        <View style={styles.grow}>
          <Text style={styles.cardTitle}>{PREVIEW_IDEA.title}</Text>
          <Text style={styles.muted}>{PREVIEW_IDEA.detail}</Text>
        </View>
      </View>
    </>
  );
}
