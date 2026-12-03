import { type Href, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import {
  defaultTabsSlotRender,
  TabList,
  Tabs,
  TabSlot,
  TabTrigger,
  type TabTriggerSlotProps,
} from 'expo-router/ui';
import { forwardRef, type ReactNode } from 'react';
import { type HostInstance, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { HeaderBackButton } from '../../components/FallbackHeaderBack';
import { viewStateHref } from '../../components/view-state';
import { colors, floatingCopilotGutter, fonts, spacing } from '../../lib/theme';

export interface WorkspaceTabDefinition {
  href: Href;
  label: string;
  name: string;
  testID: string;
}

export interface WorkspaceSectionTabDefinition {
  id: string;
  label: string;
  testID: string;
}

export function WorkspaceSectionTabs({
  activeTab,
  onSelect,
  tabs,
}: {
  activeTab: string;
  onSelect: (tabId: string) => void;
  tabs: WorkspaceSectionTabDefinition[];
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.sectionTabScroller}
      contentContainerStyle={styles.sectionTabList}
    >
      {tabs.map((tab) => {
        const selected = tab.id === activeTab;
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            testID={tab.testID}
            style={[styles.tab, styles.sectionTab, selected && styles.tabActive]}
            onPress={() => onSelect(tab.id)}
          >
            <Text numberOfLines={1} style={[styles.tabLabel, selected && styles.tabLabelActive]}>
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export function WorkspaceTabsLayout({
  fallbackHref,
  headerRight,
  hideTabList = false,
  tabs,
  title,
}: {
  fallbackHref: Href;
  headerRight?: ReactNode;
  hideTabList?: boolean;
  tabs: WorkspaceTabDefinition[];
  title: string;
}) {
  const viewParams = useLocalSearchParams();
  const navigation = useNavigation();
  const router = useRouter();

  const exitWorkspace = () => {
    const parent = navigation.getParent();
    if (parent?.canGoBack()) {
      parent.goBack();
      return;
    }
    router.replace(fallbackHref);
  };

  return (
    <View style={styles.container}>
      <SafeAreaView edges={['top']} style={styles.header}>
        <HeaderBackButton onPress={exitWorkspace} />
        <Text
          style={[styles.headerTitle, headerRight ? styles.headerTitleWithAction : undefined]}
          numberOfLines={1}
        >
          {title}
        </Text>
        {headerRight ? (
          <View style={styles.headerRightCustom}>{headerRight}</View>
        ) : (
          <View style={styles.headerRight} />
        )}
      </SafeAreaView>
      <Tabs options={{ backBehavior: 'none' }} style={styles.tabs}>
        <TabList
          accessibilityRole="tablist"
          pointerEvents={hideTabList ? 'none' : 'auto'}
          style={hideTabList ? styles.tabListHidden : styles.tabList}
        >
          {tabs.map((tab) => (
            <TabTrigger
              key={tab.name}
              asChild
              href={viewStateHref(tab.href, viewParams)}
              name={tab.name}
            >
              <WorkspaceTab accessibilityLabel={`${title}: ${tab.label} tab`} testID={tab.testID}>
                {tab.label}
              </WorkspaceTab>
            </TabTrigger>
          ))}
        </TabList>
        <TabSlot
          style={styles.content}
          renderFn={(descriptor, options) =>
            options.isFocused ? defaultTabsSlotRender(descriptor, options) : null
          }
        />
      </Tabs>
    </View>
  );
}

interface WorkspaceTabProps extends TabTriggerSlotProps {
  children: ReactNode;
}

const WorkspaceTab = forwardRef<HostInstance, WorkspaceTabProps>(function WorkspaceTab(
  { children, isFocused, style: _style, ...props },
  ref,
) {
  // TabTrigger injects layout styles for its wrapper; the shared tab owns its
  // visual state so every run and slot workspace stays consistent.
  return (
    <Pressable
      {...props}
      ref={ref}
      accessibilityRole="tab"
      accessibilityState={{ selected: isFocused }}
      style={[styles.tab, isFocused && styles.tabActive]}
    >
      <Text numberOfLines={1} style={[styles.tabLabel, isFocused && styles.tabLabelActive]}>
        {children}
      </Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.bgBase,
    flex: 1,
  },
  content: {
    flex: 1,
  },
  header: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    flexDirection: 'row',
    minHeight: 44,
  },
  headerTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeMd,
    fontWeight: '900',
    minWidth: 0,
    textAlign: 'center',
  },
  headerTitleWithAction: {
    textAlign: 'left',
  },
  headerRight: {
    width: 44,
  },
  headerRightCustom: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    paddingRight: spacing.md,
  },
  tabs: {
    flex: 1,
  },
  tabList: {
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.bgCardHover,
    borderBottomWidth: 1,
    flexDirection: 'row',
    paddingRight: floatingCopilotGutter,
  },
  tabListHidden: {
    display: 'none',
  },
  sectionTabScroller: {
    backgroundColor: colors.bgSurface,
    flexGrow: 0,
  },
  sectionTabList: {
    borderBottomColor: colors.bgCardHover,
    borderBottomWidth: 1,
    minWidth: '100%',
    paddingRight: floatingCopilotGutter,
  },
  sectionTab: {
    flex: 0,
    minWidth: 84,
  },
  tab: {
    alignItems: 'center',
    borderBottomColor: 'transparent',
    borderBottomWidth: 2,
    flex: 1,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  tabActive: {
    backgroundColor: colors.accent + '12',
    borderBottomColor: colors.accent,
  },
  tabLabel: {
    color: colors.accentHover,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  tabLabelActive: {
    color: colors.textPrimary,
  },
});
