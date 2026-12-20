import { Stack } from 'expo-router';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Text, View } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';

import { CollapsibleHeaderBar } from '../../components/CollapsibleHeader';
import { FallbackHeaderBack } from '../../components/FallbackHeaderBack';
import { colors } from '../../lib/theme';

import { DeviceButton } from './components/DeviceButton';
import { DeviceList } from './components/DeviceList';
import { DevicePanel } from './components/DevicePanel';
import { DevicesReadStatus } from './components/DevicesReadStatus';
import { deviceStyles as styles } from './styles/device-styles';
import type { DevicesScreenModel } from './use-devices-controller';

function DevicesBody({ screen }: { screen: DevicesScreenModel }) {
  const { state, actions } = screen;
  if (!state.canRead || state.refusal)
    return (
      <Text testID="companion-devices-refused" style={[styles.warn, styles.message]}>
        {state.refusal ?? 'Open a farm workspace to see its devices.'}
      </Text>
    );
  if (state.device) return <DevicePanel screen={screen} device={state.device} />;
  return (
    <View style={styles.message}>
      {state.observation.status === 'loading' ? (
        <ActivityIndicator color={colors.accent} />
      ) : (
        <Text style={styles.warn}>
          {state.focusId
            ? `${state.focusId} is not in the fleet any more.`
            : 'No device matches this link.'}
        </Text>
      )}
      <DeviceButton label="All devices" onPress={actions.closeDevice} />
    </View>
  );
}

/** One device, or why there is no list: nothing scrolls the title away. */
function FixedHeaderBody({ screen }: { screen: DevicesScreenModel }) {
  const scrollY = useSharedValue(0);
  return (
    <>
      <CollapsibleHeaderBar
        title="Devices"
        scrollY={scrollY}
        alwaysShowTitle
        leftSlot={<FallbackHeaderBack fallbackHref="/(tabs)/advanced" />}
      />
      <DevicesReadStatus screen={screen} />
      <DevicesBody screen={screen} />
    </>
  );
}

export default function DevicesScreen({ screen }: { screen: DevicesScreenModel }) {
  const { canRead, refusal, open } = screen.state;
  return (
    <KeyboardAvoidingView
      testID="companion-screen-devices"
      style={styles.page}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <Stack.Screen options={{ title: 'Devices', headerShown: false }} />
      {canRead && !refusal && !open ? (
        <DeviceList screen={screen} />
      ) : (
        <FixedHeaderBody screen={screen} />
      )}
    </KeyboardAvoidingView>
  );
}
