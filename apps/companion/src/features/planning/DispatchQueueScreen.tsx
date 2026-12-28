import { useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import type { QueueItem } from '@farmslot/protocol';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { HeaderBackButton } from '../../components/FallbackHeaderBack';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { colors } from '../../lib/theme';

import { planningListStyles as styles } from './styles/planning-lists';
import { QueueItemSheet } from './QueueItemSheet';
import type { useDispatchQueueController } from './use-dispatch-queue-controller';

export default function DispatchQueueScreen({
  screen,
}: {
  screen: ReturnType<typeof useDispatchQueueController>;
}) {
  const { state, actions } = screen;
  const scroll = useCollapsibleHeaderScroll();
  const [editing, setEditing] = useState<QueueItem | null>(null);
  return (
    <View style={styles.container} testID="companion-dispatch-queue">
      <CollapsibleHeaderBar
        title="Dispatch queue"
        scrollY={scroll.scrollY}
        leftSlot={<HeaderBackButton onPress={actions.back} />}
      />
      <ResourceReadStatus observation={state.observation} label="dispatch queue" />
      {state.observation.error ? (
        <Pressable
          testID="companion-dispatch-queue-retry"
          accessibilityRole="button"
          style={[styles.button, styles.retry]}
          disabled={!state.canRetry}
          onPress={() => void actions.retry()}
        >
          <Text style={styles.buttonText}>Retry queue read</Text>
        </Pressable>
      ) : null}
      <Animated.FlatList
        onScroll={scroll.scrollHandler}
        scrollEventThrottle={16}
        ListHeaderComponent={
          <CollapsibleLargeTitle
            title="Dispatch queue"
            subtitle={`${state.items.length} items`}
            scrollY={scroll.scrollY}
          />
        }
        data={state.items}
        keyExtractor={(item) => item.id}
        contentContainerStyle={[styles.list, { paddingBottom: state.bottomPadding }]}
        ListEmptyComponent={
          !state.canRead ? (
            <Text style={styles.empty}>Open a farm workspace to read the dispatch queue.</Text>
          ) : state.observation.status === 'loading' ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Text style={styles.empty}>No queued items in this project scope.</Text>
          )
        }
        renderItem={({ item }) => (
          <Pressable
            style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
            testID={`companion-queue-${item.id}`}
            accessibilityRole="button"
            accessibilityHint="Opens this item to view or edit it"
            onPress={() => setEditing(item)}
          >
            <Text style={styles.heading}>{item.label || item.ticketOrPr}</Text>
            <Text style={styles.status}>{item.status}</Text>
            <Text style={styles.meta}>
              {item.project} · {item.flowType} · Priority {item.priority}
            </Text>
            <Text style={styles.ref}>{item.ticketOrPr}</Text>
            <Text style={styles.ref}>{item.id}</Text>
            {item.waitingReason ? <Text style={styles.meta}>{item.waitingReason}</Text> : null}
            <Text style={styles.buttonText}>Edit</Text>
          </Pressable>
        )}
      />
      <QueueItemSheet item={editing} onClose={() => setEditing(null)} />
    </View>
  );
}
