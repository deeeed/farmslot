import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ScalePressable } from '../../components/ui/ScalePressable';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { colors } from '../../lib/theme';

import { PreviewChat } from './components/PreviewChat';
import { PreviewHome } from './components/PreviewHome';
import { PreviewProof } from './components/PreviewProof';
import { previewStyles as styles } from './styles/preview.styles';
import { PREVIEW_TABS, type PreviewDecisionOption, type PreviewTab } from './preview-fixtures';

/** A look at Companion before pairing. All state lives here and is gone when the screen closes. */
export function PreviewScreen() {
  const router = useRouter();
  const [tab, setTab] = useState<PreviewTab>('home');
  const [choice, setChoice] = useState<PreviewDecisionOption | null>(null);
  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));
  return (
    <SafeAreaView testID="companion-preview" style={styles.page}>
      <View testID="companion-preview-banner" style={styles.banner}>
        <Pressable
          testID="companion-preview-close"
          accessibilityRole="button"
          accessibilityLabel="Close preview"
          hitSlop={12}
          onPress={close}
        >
          <Ionicons name="chevron-back" size={22} color={colors.textPrimary} />
        </Pressable>
        <Text numberOfLines={1} adjustsFontSizeToFit style={styles.bannerTitle}>
          Preview mode · Sample data
        </Text>
        <ScalePressable
          testID="companion-preview-connect"
          accessibilityRole="button"
          haptic="light"
          style={styles.bannerButton}
          // Back to the connection screen it came from, or in place of the preview.
          onPress={() => router.dismissTo('/connection')}
        >
          <Text style={styles.bannerButtonText}>Connect gateway</Text>
        </ScalePressable>
      </View>
      <View style={styles.tabs}>
        <SegmentedControl
          testID="companion-preview-tabs"
          options={PREVIEW_TABS}
          value={tab}
          onChange={setTab}
        />
      </View>
      <ScrollView
        key={tab}
        testID={`companion-preview-${tab}`}
        style={styles.scroll}
        contentContainerStyle={styles.content}
      >
        {tab === 'home' ? (
          <PreviewHome choice={choice} onChoose={setChoice} onOpenChat={() => setTab('chat')} />
        ) : tab === 'chat' ? (
          <PreviewChat onOpenProof={() => setTab('proof')} />
        ) : (
          <PreviewProof />
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
