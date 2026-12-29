import { Ionicons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { PREVIEW_CHAT } from '../preview-fixtures';
import { previewStyles as styles } from '../styles/preview.styles';

import { PreviewSteps } from './PreviewSteps';

const DIFF_SIGN = { added: '+', removed: '-', context: ' ' } as const;
const DIFF_STYLE = {
  added: styles.diffAdded,
  removed: styles.diffRemoved,
  context: null,
} as const;

function DiffCard() {
  const [open, setOpen] = useState(true);
  const { diff } = PREVIEW_CHAT;
  return (
    <View style={styles.card}>
      <Pressable
        testID="companion-preview-diff-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={styles.spread}
        onPress={() => setOpen((shown) => !shown)}
      >
        <Text style={[styles.file, styles.grow]}>{diff.file}</Text>
        <Text style={styles.added}>+{diff.added}</Text>
        <Text style={styles.removed}>-{diff.removed}</Text>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={colors.textMuted} />
      </Pressable>
      {open ? (
        <View testID="companion-preview-diff" style={styles.diff}>
          {diff.lines.map((line) => (
            <Text key={line.kind + line.text} style={[styles.diffLine, DIFF_STYLE[line.kind]]}>
              {DIFF_SIGN[line.kind]} {line.text}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function PreviewChat({ onOpenProof }: { onOpenProof: () => void }) {
  return (
    <>
      <View style={styles.userBubble}>
        <Text style={styles.bubbleText}>{PREVIEW_CHAT.request}</Text>
      </View>
      <Text style={styles.eyebrow}>{PREVIEW_CHAT.agent}</Text>
      <Text style={styles.message}>{PREVIEW_CHAT.plan}</Text>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Work progress</Text>
        <PreviewSteps steps={PREVIEW_CHAT.steps} />
      </View>
      <DiffCard />
      <Text style={styles.message}>{PREVIEW_CHAT.result}</Text>
      <Pressable
        testID="companion-preview-open-proof"
        accessibilityRole="button"
        style={styles.linkButton}
        onPress={onOpenProof}
      >
        <Ionicons name="shield-checkmark-outline" size={18} color={colors.statusOk} />
        <Text style={styles.linkButtonText}>See the proof</Text>
      </Pressable>
      <Text style={styles.note}>Preview only, connect a gateway to talk to your agents.</Text>
    </>
  );
}
