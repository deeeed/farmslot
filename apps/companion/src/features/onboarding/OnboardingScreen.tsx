import { useRouter } from 'expo-router';
import React, { type ComponentRef, useEffect, useRef, useState } from 'react';
import {
  Image,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useReduceMotionPreference } from '../../components/BottomSheet';
import { useOnboardingStore } from '../../store/onboarding';

import { FeaturesSlide } from './components/FeaturesSlide';
import { HowItWorksSlide } from './components/HowItWorksSlide';
import { OnboardingFooter } from './components/OnboardingFooter';
import { WelcomeSlide } from './components/WelcomeSlide';
import { onboardingStyles as styles } from './styles/onboarding.styles';
import { ONBOARDING_SLIDES, slideIndexForOffset } from './onboarding-model';

const SLIDES = {
  welcome: WelcomeSlide,
  'how-it-works': HowItWorksSlide,
  features: FeaturesSlide,
} as const;

/**
 * Swipeable intro. `first-run` is replaced by what it leads to, so Back from the workspace never
 * returns to it; `replay` keeps the screen it was opened from.
 */
export function OnboardingScreen({ mode }: { mode: 'first-run' | 'replay' }) {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const reducedMotion = useReduceMotionPreference();
  const markSeen = useOnboardingStore((state) => state.markSeen);
  const pager = useRef<ComponentRef<typeof ScrollView>>(null);
  const [index, setIndex] = useState(0);
  const shownIndex = useRef(0);

  const showSlide = (next: number) => {
    shownIndex.current = next;
    setIndex(next);
    pager.current?.scrollTo({ x: next * width, animated: !reducedMotion });
  };
  // A rotation or split view changes the page width under a resting offset.
  useEffect(() => {
    pager.current?.scrollTo({ x: shownIndex.current * width, animated: false });
  }, [width]);

  const settle = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = slideIndexForOffset(event.nativeEvent.contentOffset.x, width);
    shownIndex.current = next;
    setIndex(next);
  };
  const connect = () => {
    void markSeen();
    if (mode === 'replay') router.dismissTo('/connection');
    else router.replace('/connection');
  };
  const preview = () => {
    void markSeen();
    if (mode === 'replay') router.push('/preview');
    else router.replace('/preview');
  };
  const skip = () => {
    void markSeen();
    if (mode === 'replay' && router.canGoBack()) router.back();
    else router.replace('/connection');
  };

  return (
    <SafeAreaView testID="companion-onboarding" style={styles.page}>
      <View style={styles.topBar}>
        <View style={styles.brand}>
          <Image
            source={require('../../../assets/icon-production.png')}
            style={styles.brandMark}
            accessibilityIgnoresInvertColors
          />
          <Text style={styles.brandName}>Farmslot</Text>
        </View>
        <Pressable
          testID="companion-onboarding-skip"
          accessibilityRole="button"
          hitSlop={12}
          onPress={skip}
        >
          <Text style={styles.skip}>{mode === 'replay' ? 'Close' : 'Skip'}</Text>
        </Pressable>
      </View>

      <ScrollView
        ref={pager}
        testID="companion-onboarding-pager"
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={settle}
        style={styles.pager}
      >
        {ONBOARDING_SLIDES.map((id, slide) => {
          const Slide = SLIDES[id];
          const hidden = slide !== index;
          return (
            <ScrollView
              key={id}
              testID={`companion-onboarding-slide-${id}`}
              style={{ width }}
              contentContainerStyle={styles.slide}
              showsVerticalScrollIndicator={false}
              accessibilityElementsHidden={hidden}
              importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
            >
              <Slide />
            </ScrollView>
          );
        })}
      </ScrollView>

      <OnboardingFooter
        index={index}
        onNext={() => showSlide(index + 1)}
        onConnect={connect}
        onPreview={preview}
      />
    </SafeAreaView>
  );
}
