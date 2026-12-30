import { useEffect, useRef } from 'react';
import { type GestureResponderEvent, Image, Text, View } from 'react-native';
import WebView from 'react-native-webview';

import { deviceVideoView } from '@farmslot/mobile-device-video';
import { pointerToVideoFraction } from '@farmslot/protocol';

import { PLAYER_DOCUMENT, PLAYER_HTML, PLAYER_ORIGIN } from '../device-player-html';
import { deviceStyles as styles } from '../styles/device-styles';
import type { DeviceControl } from '../use-device-control';
import type { DeviceVideo } from '../use-device-video';

const PLAYER_SOURCE = { html: PLAYER_HTML, baseUrl: PLAYER_DOCUMENT };
const ONLY_THE_PLAYER = [PLAYER_ORIGIN];

/** The page renders video and nothing else: it gets no credential, network, storage or touches. */
function DevicePlayer({ video, page }: { video: DeviceVideo; page: number }) {
  return (
    <WebView
      key={page}
      ref={video.webView}
      testID="device-player"
      source={PLAYER_SOURCE}
      originWhitelist={ONLY_THE_PLAYER}
      onShouldStartLoadWithRequest={({ url }) => url === PLAYER_DOCUMENT || url === 'about:blank'}
      setSupportMultipleWindows={false}
      javaScriptEnabled
      domStorageEnabled={false}
      cacheEnabled={false}
      scrollEnabled={false}
      pointerEvents="none"
      onMessage={({ nativeEvent }) => video.onPlayerMessage(page, nativeEvent.data)}
      onError={({ nativeEvent }) => video.onPlayerLost(page, nativeEvent.description)}
      onRenderProcessGone={() => video.onPlayerLost(page, 'The video player stopped')}
      onContentProcessDidTerminate={() => video.onPlayerLost(page, 'The video player stopped')}
      style={styles.player}
    />
  );
}

function LivePlayer({ video }: { video: DeviceVideo }) {
  const { player, nativePlayer } = video.live;
  if (player === 'native') {
    const NativeView = deviceVideoView();
    return (
      <NativeView
        testID="device-player"
        player={nativePlayer ?? null}
        pointerEvents="none"
        style={styles.player}
      />
    );
  }
  // Each attempt gets its own page, and none once the attempt is over.
  return video.page === null ? null : <DevicePlayer video={video} page={video.page} />;
}

interface DeviceStageProps {
  video: DeviceVideo;
  control: DeviceControl;
  /** Whether a finger is on the live stage. Must be stable: a new one lifts the finger. */
  onTouching: (touching: boolean) => void;
}

/** Touches over the video, mapped on the frame the operator sees. */
function TouchLayer({ video, control, onTouching }: DeviceStageProps) {
  const { gesture } = control;
  const painted = video.inputFrame;
  const size = useRef({ width: 0, height: 0 });
  const geometry = painted?.geomGen;
  const lastPainted = useRef(painted);
  // While the picture changes there is none; the finger still lifts from the one it touched.
  if (painted) lastPainted.current = painted;

  // A rotation under the finger, losing live video or leaving the screen lifts it.
  useEffect(
    () => () => {
      if (lastPainted.current) gesture.cancel(lastPainted.current);
      onTouching(false);
    },
    [gesture, geometry, onTouching],
  );

  if (!painted) return null;
  const point = ({ nativeEvent }: GestureResponderEvent) =>
    pointerToVideoFraction({
      clientX: nativeEvent.locationX,
      clientY: nativeEvent.locationY,
      box: { left: 0, top: 0, ...size.current },
      videoWidth: painted.width,
      videoHeight: painted.height,
    });
  return (
    <View
      testID="device-touch-layer"
      style={{ position: 'absolute', inset: 0 }}
      onLayout={({ nativeEvent }) => {
        size.current = { width: nativeEvent.layout.width, height: nativeEvent.layout.height };
      }}
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(event) => {
        onTouching(true);
        gesture.down(painted, point(event));
        // Stops Android's scroller from taking the drag before the panel re-renders.
        return true;
      }}
      onResponderMove={(event) => gesture.move(painted, point(event))}
      onResponderRelease={(event) => {
        onTouching(false);
        gesture.up(painted, point(event));
      }}
      onResponderTerminate={() => {
        onTouching(false);
        gesture.cancel(painted);
      }}
    />
  );
}

function stageLabel({ live, snapshot }: DeviceVideo): string {
  if (live.phase === 'starting') return 'Starting live video…';
  if (live.phase === 'snapshot')
    return ['Snapshot, 1 FPS', live.reason, snapshot.error].filter(Boolean).join(' · ');
  const size = live.painted ? ` · ${live.painted.width}×${live.painted.height}` : '';
  const refused = live.nativeRefused ? ` (native: ${live.nativeRefused})` : '';
  const player = live.player === 'native' ? 'native player' : `web player${refused}`;
  return `Live · ${player} · ${live.fps} FPS${live.effectiveTier ? ` · ${live.effectiveTier}` : ''}${size}`;
}

export function DeviceStage({ video, control, onTouching }: DeviceStageProps) {
  const snapshots = video.live.phase === 'snapshot';
  return (
    <View style={styles.stage}>
      {snapshots ? (
        video.snapshot.uri ? (
          <Image
            testID="device-snapshot"
            accessibilityLabel="Device snapshot"
            resizeMode="contain"
            source={{ uri: video.snapshot.uri }}
            style={styles.player}
          />
        ) : null
      ) : (
        <LivePlayer video={video} />
      )}
      <Text testID="device-stage-label" style={styles.stageLabel}>
        {stageLabel(video)}
      </Text>
      {/* Above the label, which large text can spread over the whole picture. */}
      {control.session?.inputCapability === 'ready' && !snapshots ? (
        <TouchLayer video={video} control={control} onTouching={onTouching} />
      ) : null}
    </View>
  );
}
