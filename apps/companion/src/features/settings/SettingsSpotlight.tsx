import React, {
  type ComponentRef,
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Animated, StyleSheet, View, type ViewProps } from 'react-native';

import { subscribeReduceMotion } from '../../components/ui/LivePulseDot';
import { colors, radii } from '../../lib/theme';

import { useSettingsLinkStore } from './settings-link-store';
import {
  pickSettingAnchor,
  settingAnchorCandidates,
  type SettingAnchorId,
  SETTINGS_SPOTLIGHT_MS,
  SETTINGS_SPOTLIGHT_WAIT_MS,
  type SettingsRouteParam,
  spotlightScrollOffset,
} from './settings-spotlight-model';

type ViewRef = ComponentRef<typeof View>;

export interface SettingsSpotlightState {
  activeId: SettingAnchorId | null;
  register: (id: SettingAnchorId, view: ViewRef) => () => void;
  /** Scrolls to and highlights one anchor once it is on screen, e.g. a settings search result. */
  focus: (id: SettingAnchorId) => void;
}

export const SettingsSpotlightContext = createContext<SettingsSpotlightState>({
  activeId: null,
  register: () => () => undefined,
  focus: () => undefined,
});

export interface SettingsSpotlightInput {
  requestedSection?: SettingsRouteParam;
  requestedSetting?: SettingsRouteParam;
  viewportRef: RefObject<ViewRef | null>;
  scrollTo: (y: number) => void;
  getScrollY: () => number;
}

/** Scrolls to and briefly highlights the setting a deep link names. */
export function useSettingsSpotlight({
  requestedSection,
  requestedSetting,
  viewportRef,
  scrollTo,
  getScrollY,
}: SettingsSpotlightInput): SettingsSpotlightState {
  const [activeId, setActiveId] = useState<SettingAnchorId | null>(null);
  // The target stays in the route for Copy link, so a repeat of the same link needs this signal.
  const linksOpened = useSettingsLinkStore((s) => s.opened);
  const views = useRef(new Map<SettingAnchorId, ViewRef>());
  const pending = useRef<readonly SettingAnchorId[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scroll = useRef({ scrollTo, getScrollY });
  scroll.current = { scrollTo, getScrollY };

  const reveal = useCallback(
    (waited: boolean) => {
      const id = pickSettingAnchor(pending.current, (key) => views.current.has(key), waited);
      const view = id && views.current.get(id);
      if (!view) return;
      pending.current = [];
      setActiveId(id);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setActiveId(null), SETTINGS_SPOTLIGHT_MS);
      const viewport = viewportRef.current;
      requestAnimationFrame(() =>
        viewport?.measureInWindow((_x, viewportTop, _width, viewportHeight) =>
          view.measureInWindow((_left, anchorTop, _anchorWidth, anchorHeight) =>
            scroll.current.scrollTo(
              spotlightScrollOffset({
                scrollY: scroll.current.getScrollY(),
                viewportTop,
                viewportHeight,
                anchorTop,
                anchorHeight,
              }),
            ),
          ),
        ),
      );
    },
    [viewportRef],
  );

  const seek = useCallback(
    (candidates: readonly SettingAnchorId[]) => {
      if (!candidates.length) return;
      pending.current = candidates;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => reveal(true), SETTINGS_SPOTLIGHT_WAIT_MS);
      reveal(false);
    },
    [reveal],
  );

  useEffect(() => {
    seek(settingAnchorCandidates(requestedSection, requestedSetting));
  }, [linksOpened, requestedSection, requestedSetting, seek]);

  const focus = useCallback((id: SettingAnchorId) => seek([id]), [seek]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const register = useCallback(
    (id: SettingAnchorId, view: ViewRef) => {
      views.current.set(id, view);
      reveal(false);
      return () => {
        if (views.current.get(id) === view) views.current.delete(id);
      };
    },
    [reveal],
  );

  return useMemo(() => ({ activeId, register, focus }), [activeId, register, focus]);
}

/** A view that a settings deep link can scroll to and highlight. */
export function SettingsSpotlightAnchor({
  anchor,
  children,
  ...viewProps
}: ViewProps & { anchor?: SettingAnchorId }) {
  const { activeId, register } = useContext(SettingsSpotlightContext);
  const ref = useRef<ViewRef>(null);
  useEffect(
    () => (anchor && ref.current ? register(anchor, ref.current) : undefined),
    [anchor, register],
  );
  return (
    <View {...viewProps} ref={ref} collapsable={anchor ? false : viewProps.collapsable}>
      {children}
      {anchor && activeId === anchor ? <SpotlightOverlay anchor={anchor} /> : null}
    </View>
  );
}

function SpotlightOverlay({ anchor }: { anchor: SettingAnchorId }) {
  // Static until the setting is known, so a Reduce Motion user never sees a first pulse.
  const [reduceMotion, setReduceMotion] = useState(true);
  const [opacity] = useState(() => new Animated.Value(1));
  useEffect(() => subscribeReduceMotion(setReduceMotion), []);
  useEffect(() => {
    if (reduceMotion) return;
    const leg = (toValue: number) =>
      Animated.timing(opacity, { toValue, duration: 400, useNativeDriver: true });
    const pulse = Animated.loop(Animated.sequence([leg(0.35), leg(1)]), { iterations: 3 });
    pulse.start();
    return () => {
      pulse.stop();
      opacity.setValue(1);
    };
  }, [opacity, reduceMotion]);
  return (
    <Animated.View
      pointerEvents="none"
      testID={`settings-spotlight-${anchor}`}
      style={[StyleSheet.absoluteFill, styles.overlay, { opacity }]}
    />
  );
}

const styles = StyleSheet.create({
  overlay: {
    backgroundColor: colors.accent + '1A',
    borderColor: colors.accent,
    borderRadius: radii.md,
    borderWidth: 2,
  },
});
