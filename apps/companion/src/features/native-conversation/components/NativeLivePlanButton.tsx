import { lazy, memo, Suspense, useState } from 'react';
import { Pressable, Text } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';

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
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable
        testID="companion-native-live-plan-toggle"
        accessibilityRole="button"
        accessibilityLabel="Open Live Plan"
        style={styles.artifactsBadge}
        onPress={() => setOpen(true)}
      >
        <Text style={styles.artifactsBadgeText}>Plan</Text>
      </Pressable>
      {open ? (
        <Suspense fallback={null}>
          <NativeLivePlanSheet session={session} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
});
