import type { FlashListRef, ListRenderItemInfo } from '@shopify/flash-list';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, RefreshControl, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
} from '../../../components/CollapsibleHeader';
import { FallbackHeaderBack } from '../../../components/FallbackHeaderBack';
import { FilterEmptyState } from '../../../components/FilterEmptyState';
import { HeaderFilterButton } from '../../../components/HeaderFilterButton';
import { ScrollJumpControls } from '../../../components/ScrollJumpControls';
import { useCollapsibleHeaderScroll } from '../../../components/use-collapsible-header-scroll';
import { colors } from '../../../lib/theme';
import { type DeviceListItem, deviceListItemKey } from '../device-list-model';
import { deviceListStyles as styles, LIST_BOTTOM_CLEARANCE } from '../styles/device-list-styles';
import { deviceStyles } from '../styles/device-styles';
import type { DevicesScreenModel } from '../use-devices-controller';

import { DeviceCard } from './DeviceCard';
import { DeviceFilterBar } from './DeviceFilterBar';
import { DeviceHostHeader, IdleToggle } from './DeviceListRows';
import { DevicesReadStatus } from './DevicesReadStatus';

const AnimatedDeviceList = createAnimatedFlashList<DeviceListItem>();
const itemType = ({ type }: DeviceListItem) => type;

function useDeviceRow({ state, actions, list }: DevicesScreenModel) {
  const { cleaningId } = state;
  const { openDevice, confirmRetryClean } = actions;
  const { toggleHostFold, toggleIdle, clearFilters } = list.actions;
  return useCallback(
    ({ item }: ListRenderItemInfo<DeviceListItem>) => {
      switch (item.type) {
        case 'host':
          return <DeviceHostHeader item={item} onToggle={toggleHostFold} />;
        case 'idle':
          return (
            <IdleToggle
              machine={item.machine}
              count={item.count}
              allShutDown={item.allShutDown}
              expanded={item.expanded}
              onToggle={toggleIdle}
            />
          );
        case 'no-match':
          return (
            <FilterEmptyState
              message="No devices match the search or filters."
              onClear={clearFilters}
            />
          );
        case 'device':
          return (
            <DeviceCard
              device={item.device}
              cleaning={cleaningId === item.device.id}
              onOpen={openDevice}
              onRetryClean={confirmRetryClean}
            />
          );
      }
    },
    [cleaningId, openDevice, confirmRetryClean, toggleHostFold, toggleIdle, clearFilters],
  );
}

export function DeviceList({ screen }: { screen: DevicesScreenModel }) {
  const { state, actions } = screen;
  const { list, filters } = screen.list;
  const insets = useSafeAreaInsets();
  const listRef = useRef<FlashListRef<DeviceListItem>>(null);
  const [barHeight, setBarHeight] = useState(112);
  const scroll = useCollapsibleHeaderScroll({
    subBarHeight: barHeight,
    searchQuery: filters.query,
  });
  const { onTitleLayout, scrollY, reset } = scroll;
  const renderItem = useDeviceRow(screen);

  // Other filters are other lists: start each at its top, with the bar in view.
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    reset();
  }, [filters, reset]);

  const { running, physical, total } = list.fleet;
  const header = useMemo(
    () => (
      <View>
        <CollapsibleLargeTitle
          title="Devices"
          subtitle={
            total > 0 ? `${running} running · ${physical} physical · ${total} total` : undefined
          }
          scrollY={scrollY}
          style={styles.largeTitle}
          onLayout={onTitleLayout}
        />
        <View style={{ height: barHeight }} />
      </View>
    ),
    [barHeight, onTitleLayout, scrollY, running, physical, total],
  );
  const scrollToTop = useCallback(
    () => listRef.current?.scrollToOffset({ offset: 0, animated: true }),
    [],
  );

  return (
    <>
      <CollapsibleHeaderBar
        title="Devices"
        scrollY={scrollY}
        leftSlot={<FallbackHeaderBack fallbackHref="/(tabs)/advanced" />}
        rightSlot={<HeaderFilterButton compact />}
        onPressTitle={scrollToTop}
        searchTrigger={scroll.searchTrigger}
      />
      <DevicesReadStatus screen={screen} />
      <View style={styles.viewport}>
        <CollapsibleSubBar scroll={scroll} maxHeight={barHeight} onMeasuredHeight={setBarHeight}>
          <DeviceFilterBar model={screen.list} search={scroll.search} />
        </CollapsibleSubBar>
        <AnimatedDeviceList
          ref={listRef}
          testID="companion-devices-list"
          data={list.items}
          getItemType={itemType}
          keyExtractor={deviceListItemKey}
          renderItem={renderItem}
          onScroll={scroll.scrollHandler}
          onContentSizeChange={scroll.onContentSizeChange}
          onLayout={scroll.onLayout}
          scrollEventThrottle={16}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={header}
          contentContainerStyle={[
            styles.listContent,
            { paddingBottom: insets.bottom + LIST_BOTTOM_CLEARANCE },
          ]}
          refreshControl={
            <RefreshControl
              refreshing={state.refreshing}
              onRefresh={actions.refresh}
              progressViewOffset={barHeight}
              tintColor={colors.accent}
            />
          }
          ListEmptyComponent={
            state.observation.status === 'loading' ? (
              <ActivityIndicator color={colors.accent} />
            ) : (
              <Text style={deviceStyles.muted}>No hosts in this machine scope.</Text>
            )
          }
        />
        <ScrollJumpControls scrollY={scrollY} onScrollToTop={scrollToTop} />
      </View>
    </>
  );
}
