import { lazy, memo, Suspense } from 'react';
import { Pressable, Text } from 'react-native';

import { LIVE_PLAN_PANEL_FIELD, type NativeSessionInfo } from '@farmslot/protocol';

import { useViewChoice } from '../../../components/view-state';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

// The sheet pulls in routing and planning caches; load it on first open only.
const NativeLivePlanSheet = lazy(() =>
  import('./NativeLivePlanSheet').then((module) => ({ default: module.NativeLivePlanSheet })),
);

/** One-tap header chip that opens the Live Plan top sheet bound to this session. */
export const NativeLivePlanButton = memo(function NativeLivePlanButton({
  session,
}: {
  session: NativeSessionInfo;
}) {
  // Shared `livePlan=open` view state, so reload, Back and shared links restore the sheet.
  const [panel, setPanel] = useViewChoice(LIVE_PLAN_PANEL_FIELD);
  const open = panel === 'open';
  return (
    <>
      <Pressable
        testID="companion-native-live-plan-toggle"
        accessibilityRole="button"
        accessibilityLabel="Open Live Plan"
        style={styles.artifactsBadge}
        onPress={() => setPanel('open')}
      >
        <Text style={styles.artifactsBadgeText}>Plan</Text>
      </Pressable>
      {open ? (
        <Suspense fallback={null}>
          <NativeLivePlanSheet session={session} onClose={() => setPanel('closed')} />
        </Suspense>
      ) : null}
    </>
  );
});
