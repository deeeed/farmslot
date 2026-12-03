import { useLocalSearchParams, useSegments } from 'expo-router';

import { routeParamString } from '../../../../features/workspace-shared/route-params';
import {
  SlotWorkspaceTabsProvider,
  useSlotWorkspaceHeaderRight,
} from '../../../../features/workspace-shared/slot-workspace-tabs';
import { WorkspaceTabsLayout } from '../../../../features/workspace-shared/WorkspaceTabsLayout';

function SlotWorkspaceTabsContent({ resolvedSlotId }: { resolvedSlotId: string }) {
  const segments = useSegments();
  const headerRight = useSlotWorkspaceHeaderRight();
  const params = { slotId: resolvedSlotId };
  const activeSegment = segments[segments.length - 1];
  const isUnifiedSlotRoute = activeSegment === 'slot' || !activeSegment;

  return (
    <WorkspaceTabsLayout
      fallbackHref="/(tabs)/fleet"
      title={resolvedSlotId}
      headerRight={isUnifiedSlotRoute ? headerRight : null}
      hideTabList={isUnifiedSlotRoute}
      tabs={[
        {
          href: { pathname: '/workspace/slot/[slotId]/slot', params },
          label: 'Slot',
          name: 'slot',
          testID: 'companion-slot-tab-slot',
        },
        {
          href: { pathname: '/workspace/slot/[slotId]/terminal', params },
          label: 'Terminal',
          name: 'terminal',
          testID: 'companion-slot-tab-terminal',
        },
        {
          href: { pathname: '/workspace/slot/[slotId]/diff', params },
          label: 'Diff',
          name: 'diff',
          testID: 'companion-slot-tab-diff',
        },
      ]}
    />
  );
}

export default function SlotWorkspaceTabsLayout() {
  const { slotId } = useLocalSearchParams<{ slotId: string | string[] }>();
  const resolvedSlotId = routeParamString(slotId);

  return (
    <SlotWorkspaceTabsProvider>
      <SlotWorkspaceTabsContent resolvedSlotId={resolvedSlotId} />
    </SlotWorkspaceTabsProvider>
  );
}
