import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler } from 'react-native';

import {
  settingsCategoryForLink,
  type SettingsCategoryId,
  type SettingsSearchResult,
} from './settings-hub-model';
import { useSettingsLinkStore } from './settings-link-store';
import type { SettingAnchorId, SettingsRouteParam } from './settings-spotlight-model';

export interface SettingsCategoryNavInput {
  requestedSection?: SettingsRouteParam;
  requestedSetting?: SettingsRouteParam;
  quickAsksSheetOpen: boolean;
  scrollToTop: () => void;
  focus: (anchor: SettingAnchorId) => void;
}

/** Which settings category is open, the hub search query, and the links and gestures that move them. */
export function useSettingsCategoryNav({
  requestedSection,
  requestedSetting,
  quickAsksSheetOpen,
  scrollToTop,
  focus,
}: SettingsCategoryNavInput) {
  const [category, setCategory] = useState<SettingsCategoryId | null>(null);
  const [query, setQuery] = useState('');
  const linksOpened = useSettingsLinkStore((s) => s.opened);
  const shown = useRef(category);
  shown.current = category;

  // Only a change of screen starts at the top; a link into the open category keeps the
  // spotlight's own scroll.
  const openCategory = useCallback(
    (next: SettingsCategoryId | null) => {
      if (next === shown.current) return;
      shown.current = next;
      setCategory(next);
      scrollToTop();
    },
    [scrollToTop],
  );

  // A settings link opens the category that holds its control; the spotlight then finds the row.
  useEffect(() => {
    const target = settingsCategoryForLink(requestedSection, requestedSetting);
    if (target) openCategory(target);
  }, [linksOpened, openCategory, requestedSection, requestedSetting]);

  // The Quick Asks sheet lives in Chat & Voice, so a `sheet=quick-asks` link opens it there.
  useEffect(() => {
    if (quickAsksSheetOpen) openCategory('chat-voice');
  }, [openCategory, quickAsksSheetOpen]);

  // Android back leaves a category for the hub, only while Settings is the focused screen.
  useFocusEffect(
    useCallback(() => {
      if (!category) return undefined;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        openCategory(null);
        return true;
      });
      return () => sub.remove();
    }, [category, openCategory]),
  );

  const openResult = useCallback(
    (result: SettingsSearchResult) => {
      setQuery('');
      openCategory(result.category);
      focus(result.anchor);
    },
    [focus, openCategory],
  );

  return { category, openCategory, query, setQuery, openResult };
}
