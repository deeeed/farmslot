import { Ionicons } from '@expo/vector-icons';
import type { useRouter } from 'expo-router';
import { useCallback, useMemo } from 'react';
import { Pressable } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { colors } from '../../lib/theme';

import {
  NativeHeaderActions,
  NativeHeaderTitle,
  useNativeHeaderIdentityInfo,
} from './components/NativeHeaderIdentity';

interface NativeStackOptionsInput {
  runId: string | undefined;
  router: ReturnType<typeof useRouter>;
  /** The open session; undefined on the launcher, which keeps a plain title. */
  session: NativeSessionInfo | undefined;
  workerLabel: string | undefined;
  hasSavedOutput: boolean;
  readSaved: () => Promise<void> | void;
  watched: boolean;
  onToggleWatch?: () => void;
}

/** Row 1 lives in the nav bar: session title, provider and node, and compact icon actions. */
export function useNativeStackOptions({
  runId,
  router,
  session,
  workerLabel,
  hasSavedOutput,
  readSaved,
  watched,
  onToggleWatch,
}: NativeStackOptionsInput) {
  const info = useNativeHeaderIdentityInfo(session, workerLabel);
  const onReadSaved = useCallback(() => void readSaved(), [readSaved]);
  return useMemo(() => {
    const openConnection = () => router.push('/connection');
    return {
      title: 'Conversation',
      headerBackTitle: runId ? 'Run' : 'Back',
      ...(info ? { headerTitle: () => <NativeHeaderTitle info={info} /> } : {}),
      headerRight: () =>
        info ? (
          <NativeHeaderActions
            info={info}
            watched={watched}
            onToggleWatch={onToggleWatch}
            hasSavedOutput={hasSavedOutput}
            onReadSaved={onReadSaved}
            onOpenConnection={openConnection}
          />
        ) : (
          <Pressable
            testID="companion-native-connection"
            accessibilityRole="button"
            accessibilityLabel="Connection"
            hitSlop={6}
            onPress={openConnection}
          >
            <Ionicons name="cloud-outline" size={20} color={colors.textPrimary} />
          </Pressable>
        ),
    };
  }, [runId, router, info, watched, onToggleWatch, hasSavedOutput, onReadSaved]);
}
