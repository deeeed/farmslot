import { FlashList } from '@shopify/flash-list';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import type { EvalLiveGroup } from '@farmslot/protocol';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { evalsStyles as styles } from '../styles/evals.styles';

/** Every case or batch of the list, to go straight to one of them. */
export function CaseJumpSheet({
  visible,
  title,
  groups,
  onPick,
  onClose,
}: {
  visible: boolean;
  title: string;
  groups: readonly EvalLiveGroup[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <BottomSheet visible={visible} onClose={onClose} detents={[0.6, 0.88]} initialDetentIndex={0}>
      <BottomSheetHeader title={title} onClose={onClose} />
      <View style={styles.viewport}>
        <FlashList
          data={groups}
          keyExtractor={({ id }) => id}
          renderScrollComponent={BottomSheetScrollView}
          renderItem={({ item }) => (
            <Pressable
              testID={`evals-jump-${item.id}`}
              accessibilityRole="button"
              style={styles.jumpRow}
              onPress={() => onPick(item.id)}
            >
              <Text numberOfLines={2} style={styles.title}>
                {item.label}
              </Text>
              <Text style={styles.body}>{item.counts}</Text>
            </Pressable>
          )}
        />
      </View>
    </BottomSheet>
  );
}
