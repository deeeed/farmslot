// Microphone capture for voice dictation: the browser's MediaRecorder behind small interfaces.
import { readMicrophoneChoice } from './microphone-input.js';

export const VOICE_RECORDING_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
] as const;

export interface MediaTrackLike {
  /** The device's own name, also when the system default chose it. */
  readonly label?: string;
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaTrackLike[];
}

export interface MediaRecorderLike {
  readonly state: string;
  readonly mimeType?: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: { error?: { message?: string } }) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface VoiceRecorderFactory<TStream extends MediaStreamLike = MediaStream> {
  isTypeSupported?: (mimeType: string) => boolean;
  create: (
    stream: TStream,
    options: { mimeType: string; audioBitsPerSecond?: number },
  ) => MediaRecorderLike;
}

/** Test seams; the browser's own microphone and recorder apply when neither is given. */
export interface VoiceCaptureDeps<TStream extends MediaStreamLike = MediaStream> {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<TStream>;
  recorderFactory?: VoiceRecorderFactory<TStream> | null;
  /** The chosen device, or `''` for the system default. */
  microphoneChoice?: () => string;
}

/** A microphone paired with a recorder that accepts its stream. */
export interface VoiceCapture<TStream extends MediaStreamLike = MediaStreamLike> {
  selectMimeType(acceptedMimeTypes?: readonly string[]): string | null;
  /** `null` when `isCurrent` turned false while the browser asked for permission. */
  open(mimeType: string, isCurrent: () => boolean): Promise<OpenedMicrophone<TStream> | null>;
}

export interface OpenedMicrophone<TStream extends MediaStreamLike = MediaStreamLike> {
  stream: TStream;
  recorder: MediaRecorderLike;
  /** The name of the device that really opened; empty when the browser gives none. */
  microphone: string;
}

const MIC_AUDIO: MediaTrackConstraints = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
};

/** What `getUserMedia` throws when the device asked for is not connected. */
const isMissingDevice = (cause: unknown) =>
  cause instanceof Error && ['OverconstrainedError', 'NotFoundError'].includes(cause.name);

function baseMimeType(mime: string): string {
  return mime.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function adaptNativeMediaRecorder(native: MediaRecorder): MediaRecorderLike {
  const adapter: MediaRecorderLike = {
    get state() {
      return native.state;
    },
    get mimeType() {
      return native.mimeType;
    },
    ondataavailable: null,
    onstop: null,
    onerror: null,
    start(timeslice?: number) {
      native.start(timeslice);
    },
    stop() {
      native.stop();
    },
  };

  native.ondataavailable = (event: BlobEvent) => {
    adapter.ondataavailable?.({ data: event.data });
  };
  native.onstop = () => {
    adapter.onstop?.();
  };
  native.onerror = (event: Event) => {
    const maybeError = 'error' in event ? event.error : undefined;
    const message =
      maybeError instanceof Error
        ? maybeError.message
        : typeof maybeError === 'object' &&
            maybeError !== null &&
            'message' in maybeError &&
            typeof maybeError.message === 'string'
          ? maybeError.message
          : undefined;
    adapter.onerror?.({ error: message ? { message } : undefined });
  };

  return adapter;
}

function defaultVoiceRecorderFactory(): VoiceRecorderFactory<MediaStream> | null {
  if (typeof MediaRecorder !== 'function') return null;
  return {
    isTypeSupported: (mimeType) =>
      typeof MediaRecorder.isTypeSupported === 'function'
        ? MediaRecorder.isTypeSupported(mimeType)
        : true,
    create: (stream, options) => adaptNativeMediaRecorder(new MediaRecorder(stream, options)),
  };
}

/** Pick the highest-priority compressed audio MIME type supported by both browser and engine. */
export function selectSupportedVoiceMimeType(
  acceptedMimeTypes?: readonly string[] | null,
  recorderFactory: Pick<
    VoiceRecorderFactory<MediaStreamLike>,
    'isTypeSupported'
  > | null = defaultVoiceRecorderFactory(),
): string | null {
  if (!recorderFactory) return null;
  const accepted =
    acceptedMimeTypes && acceptedMimeTypes.length > 0
      ? new Set(acceptedMimeTypes.map((m) => baseMimeType(m)))
      : null;

  for (const candidate of VOICE_RECORDING_MIME_CANDIDATES) {
    if (accepted && !accepted.has(baseMimeType(candidate))) continue;
    if (typeof recorderFactory.isTypeSupported === 'function') {
      if (recorderFactory.isTypeSupported(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return null;
}

function pairCapture<TStream extends MediaStreamLike>(
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<TStream>,
  recorderFactory: VoiceRecorderFactory<TStream>,
  microphoneChoice: () => string = readMicrophoneChoice,
): VoiceCapture<TStream> {
  /** The chosen microphone, or the system default while that one is not connected. */
  const openMicrophone = async (isCurrent: () => boolean): Promise<TStream | null> => {
    const chosen = microphoneChoice();
    if (chosen) {
      try {
        return await getUserMedia({ audio: { ...MIC_AUDIO, deviceId: { exact: chosen } } });
      } catch (cause) {
        if (!isMissingDevice(cause)) throw cause;
        if (!isCurrent()) return null;
      }
    }
    return getUserMedia({ audio: MIC_AUDIO });
  };
  return {
    selectMimeType: (accepted) => selectSupportedVoiceMimeType(accepted, recorderFactory),
    async open(mimeType, isCurrent) {
      const stream = await openMicrophone(isCurrent);
      if (!stream) return null;
      if (!isCurrent()) {
        stopMediaStream(stream);
        return null;
      }
      const microphone = stream.getTracks()[0]?.label ?? '';
      try {
        try {
          return {
            stream,
            microphone,
            recorder: recorderFactory.create(stream, { mimeType, audioBitsPerSecond: 32_000 }),
          };
        } catch {
          // Some browsers refuse the bit rate; their default still records.
          return { stream, microphone, recorder: recorderFactory.create(stream, { mimeType }) };
        }
      } catch (error) {
        stopMediaStream(stream);
        throw error;
      }
    },
  };
}

/** `null` when this browser cannot record. */
export function resolveVoiceCapture(): VoiceCapture<MediaStream> | null;
export function resolveVoiceCapture<TStream extends MediaStreamLike>(
  deps: VoiceCaptureDeps<TStream>,
): VoiceCapture | null;
export function resolveVoiceCapture<TStream extends MediaStreamLike = MediaStream>(
  deps: VoiceCaptureDeps<TStream> = {},
): VoiceCapture | null {
  if ('getUserMedia' in deps || 'recorderFactory' in deps)
    return deps.getUserMedia && deps.recorderFactory
      ? pairCapture(deps.getUserMedia, deps.recorderFactory, deps.microphoneChoice)
      : null;
  const recorderFactory = defaultVoiceRecorderFactory();
  if (
    !recorderFactory ||
    typeof navigator === 'undefined' ||
    typeof navigator.mediaDevices?.getUserMedia !== 'function'
  )
    return null;
  return pairCapture(
    (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    recorderFactory,
  );
}

export function stopMediaStream(stream: MediaStreamLike | null): void {
  for (const track of stream?.getTracks() ?? []) track.stop();
}
