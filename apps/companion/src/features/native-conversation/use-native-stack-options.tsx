import { Ionicons } from '@expo/vector-icons';
import type { useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Pressable } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { SESSION_OUTLINE_FIELDS } from '@farmslot/protocol/client-cache';

import { useViewChoice } from '../../components/view-state';
import { colors } from '../../lib/theme';

import {
  NativeHeaderActions,
  NativeHeaderTitle,
  useNativeHeaderIdentityInfo,
} from './components/NativeHeaderIdentity';
import type { useNativeConversationController } from './use-native-conversation-controller';

interface NativeStackOptionsInput {
  runId: string | undefined;
  router: ReturnType<typeof useRouter>;
  /** The open session; undefined on the launcher, which keeps a plain title. */
  session: NativeSessionInfo | undefined;
  viewModel: Pick<
    ReturnType<typeof useNativeConversationController>['viewModel'],
    'workerLabel' | 'historyObservation'
  >;
  watched: boolean;
  onToggleWatch?: () => void;
  /** The header strip offers the model, so the nav bar does not repeat it. */
  canChangeModel: boolean;
}

/** Row 1 lives in the nav bar: session title, provider and node, and compact icon actions. */
export function useNativeStackOptions({
  runId,
  router,
  session,
  viewModel: { workerLabel, historyObservation },
  watched,
  onToggleWatch,
  canChangeModel,
}: NativeStackOptionsInput) {
  const info = useNativeHeaderIdentityInfo(
    session,
    workerLabel,
    historyObservation.data?.openingPrompt,
    canChangeModel,
  );
  const [, setOutlineTab] = useViewChoice(SESSION_OUTLINE_FIELDS.tab);
  const onOpenOutline = useCallback(() => setOutlineTab('bookmarks'), [setOutlineTab]);
  const [openId, setOpenId] = useState<string>();
  const onOpenDetails = useCallback(() => setOpenId(info?.id), [info?.id]);
  const stackScreenOptions = useMemo(() => {
    const openConnection = () => router.push('/connection');
    return {
      title: 'Conversation',
      headerBackTitle: runId ? 'Run' : 'Back',
      ...(info ? { headerTitle: () => <NativeHeaderTitle info={info} /> } : {}),
      headerRight: () =>
        info ? (
          <NativeHeaderActions
            info={info}
            onOpenDetails={onOpenDetails}
            watched={watched}
            onToggleWatch={onToggleWatch}
            onOpenOutline={onOpenOutline}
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
  }, [runId, router, info, watched, onToggleWatch, onOpenOutline, onOpenDetails]);
  return {
    stackScreenOptions,
    details:
      info && openId === info.id
        ? {
            info,
            onClose: () => setOpenId(undefined),
            onOpenConnection: () => router.push('/connection'),
          }
        : undefined,
  };
}
