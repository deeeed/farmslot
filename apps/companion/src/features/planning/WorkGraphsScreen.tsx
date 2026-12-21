import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { planCountLabel } from '@farmslot/protocol';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { HeaderBackButton } from '../../components/FallbackHeaderBack';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { colors } from '../../lib/theme';

import { planningListStyles as styles } from './styles/planning-lists';
import type { useWorkGraphsController } from './use-work-graphs-controller';

export default function WorkGraphsScreen({
  screen,
}: {
  screen: ReturnType<typeof useWorkGraphsController>;
}) {
  const { state, actions } = screen;
  const scroll = useCollapsibleHeaderScroll();
  return (
    <View style={styles.container} testID="companion-work-graphs">
      <CollapsibleHeaderBar
        title="Plans"
        scrollY={scroll.scrollY}
        leftSlot={<HeaderBackButton onPress={actions.back} />}
      />
      <ResourceReadStatus observation={state.observation} label="plans" />
      {state.observation.error ? (
        <Pressable
          testID="companion-work-graphs-retry"
          accessibilityRole="button"
          style={[styles.button, styles.retry]}
          disabled={!state.canRetry}
          onPress={() => void actions.retry()}
        >
          <Text style={styles.buttonText}>Retry graph read</Text>
        </Pressable>
      ) : null}
      <Animated.FlatList
        onScroll={scroll.scrollHandler}
        scrollEventThrottle={16}
        ListHeaderComponent={
          <CollapsibleLargeTitle
            title="Plans"
            subtitle={planCountLabel(state.graphs.length, 'plan')}
            scrollY={scroll.scrollY}
          />
        }
        data={state.graphs}
        keyExtractor={({ graph }) => graph.id}
        contentContainerStyle={[styles.list, { paddingBottom: state.bottomPadding }]}
        ListEmptyComponent={
          !state.canRead ? (
            <Text style={styles.empty}>Open a farm workspace to read plans.</Text>
          ) : state.observation.status === 'loading' ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Text style={styles.empty}>No plans in this project scope.</Text>
          )
        }
        renderItem={({ item }) => {
          const expanded = state.selectedGraphId === item.graph.id;
          return (
            <View style={styles.card}>
              <Pressable
                testID={`companion-work-graph-${item.graph.id}`}
                accessibilityRole="button"
                accessibilityState={{ expanded }}
                onPress={() => actions.selectGraph(item.graph.id)}
              >
                <Text style={styles.heading}>{item.graph.title}</Text>
                <Text style={styles.status}>{item.graph.status}</Text>
                <Text style={styles.meta}>
                  {item.graph.project} · {planCountLabel(item.nodes.length, 'step')} ·{' '}
                  {planCountLabel(item.edges.length, 'link')}
                </Text>
                <Text style={styles.ref}>{item.graph.id}</Text>
              </Pressable>
              {expanded ? (
                <View
                  style={styles.details}
                  testID={`companion-work-graph-${item.graph.id}-details`}
                >
                  {item.nodes.map((node) => (
                    <View key={node.id} style={styles.node}>
                      <Text style={styles.heading}>
                        {node.reference?.title ?? node.backlogItemId ?? node.id}
                      </Text>
                      <Text style={styles.status}>{node.status}</Text>
                      <Text style={styles.ref}>{node.id}</Text>
                      {node.waitingOn.map((reason, index) => (
                        <Text key={index} style={styles.meta}>
                          {reason.detail}
                        </Text>
                      ))}
                    </View>
                  ))}
                  {item.edges.map((edge) => (
                    <Text key={edge.id} style={styles.meta}>
                      {edge.fromNodeId} → {edge.toNodeId} · {edge.status}
                    </Text>
                  ))}
                </View>
              ) : null}
            </View>
          );
        }}
      />
    </View>
  );
}
