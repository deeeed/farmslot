// The checklist's microphone test: 2 seconds of sound, then the speech engine dictation would use.
import type { GatewayVoiceSttCapability } from '@farmslot/protocol';

import {
  diagnoseMicrophone,
  readMicrophoneSurroundings,
} from '../chat/voice/microphone-problem.js';
import { HEARD_PEAK, listenToStream } from '../chat/voice/sound-level.js';
import { availableVoiceEngines, selectVoiceEngine } from '../chat/voice/voice-engine.js';
import {
  type MediaRecorderLike,
  resolveVoiceCapture,
  stopMediaStream,
} from '../chat/voice/voice-recorder.js';

const CAPTURE_MS = 2_000;

export interface MicrophoneSelfTest {
  works: boolean;
  message: string;
}

const failed = (message: string): MicrophoneSelfTest => ({ works: false, message });

/** Records until `CAPTURE_MS` has passed, or the device or the page goes away. */
function recordClip(recorder: MediaRecorderLike, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const chunks: Blob[] = [];
    const finish = () => {
      if (recorder.state !== 'inactive') recorder.stop();
    };
    const timer = setTimeout(finish, CAPTURE_MS);
    signal.addEventListener('abort', finish, { once: true });
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
    };
    recorder.ondataavailable = ({ data }) => chunks.push(data);
    recorder.onerror = ({ error }) => {
      settle();
      reject(new Error(error?.message || 'the recorder failed'));
    };
    recorder.onstop = () => {
      settle();
      resolve(new Blob(chunks, { type: recorder.mimeType }));
    };
    recorder.start();
  });
}

/** Never throws: whatever goes wrong is the answer. Undefined when `signal` ended it. */
export async function testMicrophone(
  speech: GatewayVoiceSttCapability | undefined,
  signal: AbortSignal,
): Promise<MicrophoneSelfTest | undefined> {
  const capture = resolveVoiceCapture();
  const engine = selectVoiceEngine(availableVoiceEngines(speech));
  const mimeType = capture?.selectMimeType(engine?.acceptedMimeTypes);
  const explain = async (cause: unknown) =>
    failed(diagnoseMicrophone(cause, await readMicrophoneSurroundings()).message);
  if (!capture || !mimeType) return explain(null);
  let opened: Awaited<ReturnType<typeof capture.open>>;
  try {
    opened = await capture.open(mimeType, () => !signal.aborted);
  } catch (cause) {
    return explain(cause);
  }
  if (!opened) return undefined;
  let loudest = 0;
  let clip: Blob;
  let stopListening: (() => void) | undefined;
  try {
    stopListening = listenToStream(opened.stream, ({ peak }) => {
      loudest = Math.max(loudest, peak);
    });
    clip = await recordClip(opened.recorder, signal);
  } catch (cause) {
    return failed(`Could not record: ${cause instanceof Error ? cause.message : String(cause)}`);
  } finally {
    stopListening?.();
    stopMediaStream(opened.stream);
  }
  if (signal.aborted) return undefined;
  const name = opened.microphone || 'The microphone';
  if (loudest < HEARD_PEAK)
    return failed(`${name} opened, but nothing was heard. Unmute it, speak, and test again.`);
  if (engine?.id !== 'gateway')
    return {
      works: true,
      message: `${name} works. ${engine ? 'Dictation runs on this device.' : 'No speech-to-text is available for dictation yet.'}`,
    };
  try {
    const transcribe = await engine.prepare();
    await transcribe?.(clip, {}, undefined, signal);
    return { works: true, message: `${name} works, and the gateway's speech-to-text answered.` };
  } catch (cause) {
    if (signal.aborted) return undefined;
    return failed(
      `${name} works, but the gateway's speech-to-text failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}
