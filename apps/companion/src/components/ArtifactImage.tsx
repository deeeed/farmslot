import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Image, type ImageErrorEvent, type ImageLoadEvent, type ImageProps } from 'react-native';

import {
  type ArtifactImageState,
  forgetArtifactImage,
  reportArtifactImage,
  traceArtifactImage,
} from '../farmslot/d12-native-proof';
import { type ArtifactReadStage, useArtifactImageSource } from '../hooks/useHeldContent';
import type { ArtifactHttpHeaders } from '../lib/artifact-url';

let mounts = 0;

export type ArtifactImageProps = Omit<ImageProps, 'source'> & {
  artifact: { path: string; sha256?: string };
  uri: string;
  authHeaders?: ArtifactHttpHeaders;
  /** Fires when SHA-256 verification fails or the held/network read is unavailable (so `<Image onError>` never fires). */
  onReadFailure?: (reason: 'mismatch' | 'unavailable') => void;
};

function shallowHeadersEqual(
  prev: ArtifactHttpHeaders | undefined,
  next: ArtifactHttpHeaders | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (prev[key] !== next[key]) return false;
  }
  return true;
}

function areArtifactImagePropsEqual(
  prev: Readonly<ArtifactImageProps>,
  next: Readonly<ArtifactImageProps>,
): boolean {
  if (prev.uri !== next.uri) return false;
  if (prev.artifact.path !== next.artifact.path || prev.artifact.sha256 !== next.artifact.sha256) {
    return false;
  }
  if (!shallowHeadersEqual(prev.authHeaders, next.authHeaders)) return false;

  const prevEntries = Object.entries(prev);
  const nextKeys = Object.keys(next);
  if (prevEntries.length !== nextKeys.length) return false;
  for (const [key, value] of prevEntries) {
    if (key === 'artifact' || key === 'uri' || key === 'authHeaders') continue;
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false;
    if (!Object.is(value, Reflect.get(next, key))) return false;
  }
  return true;
}

/** A run artifact image that renders held evidence bytes first, offline and online. */
export const ArtifactImage = React.memo(function ArtifactImage({
  artifact,
  uri,
  authHeaders,
  onLoad,
  onError,
  onReadFailure,
  ...props
}: ArtifactImageProps) {
  const [mountId] = useState(() => ++mounts);
  const trace = useCallback(
    (run: number, stage: ArtifactReadStage, fetch?: { bytes: number } | { error: string }) => {
      traceArtifactImage(mountId, run, stage, fetch);
    },
    [mountId],
  );
  const { source, read } = useArtifactImageSource(
    uri,
    authHeaders,
    artifact,
    __DEV__ ? trace : undefined,
  );
  const onReadFailureRef = useRef(onReadFailure);
  onReadFailureRef.current = onReadFailure;
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (read === 'mismatch' || read === 'unavailable') {
      onReadFailureRef.current?.(read);
    }
  }, [read, uri, artifact.path, artifact.sha256]);
  // The native outcome for the source it belongs to; a new source starts loading again.
  const [shown, setShown] = useState<{ source: typeof source; loaded: boolean }>();
  const state: ArtifactImageState =
    read === 'mismatch'
      ? 'mismatch'
      : read === 'unavailable'
        ? 'failed'
        : shown && shown.source === source
          ? shown.loaded
            ? 'loaded'
            : 'failed'
          : 'loading';
  const id = artifact.sha256 ?? artifact.path;
  const { path } = artifact;
  useEffect(() => {
    if (__DEV__) reportArtifactImage({ id, path, state, mountId, read });
  }, [id, mountId, path, read, state]);
  useEffect(() => () => forgetArtifactImage(mountId), [mountId]);

  const handleLoad = useCallback(
    (event: ImageLoadEvent) => {
      setShown({ source, loaded: true });
      onLoadRef.current?.(event);
    },
    [source],
  );
  const handleError = useCallback(
    (event: ImageErrorEvent) => {
      setShown({ source, loaded: false });
      onErrorRef.current?.(event);
    },
    [source],
  );

  return <Image {...props} source={source} onLoad={handleLoad} onError={handleError} />;
}, areArtifactImagePropsEqual);
