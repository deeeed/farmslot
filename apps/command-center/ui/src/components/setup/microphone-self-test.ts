// The checklist's microphone test: 2 seconds of sound, then the speech engines dictation can use.
import type { GatewayVoiceSttCapability } from '@farmslot/protocol';

import {
  diagnoseMicrophone,
  readMicrophoneSurroundings,
} from '../chat/voice/microphone-problem.js';
import { HEARD_PEAK, listenToStream } from '../chat/voice/sound-level.js';
import {
  availableVoiceEngines,
  selectVoiceEngine,
  type VoiceEngine,
} from '../chat/voice/voice-engine.js';
import {
  type MediaRecorderLike,
  resolveVoiceCapture,
  stopMediaStream,
} from '../chat/voice/voice-recorder.js';

const CAPTURE_MS = 2_000;
/** Recorded speech of this app's own, for a gateway that must not hear the reader. */
const SAMPLE_CLIP_URL = new URL('../../assets/voice-test.wav', import.meta.url).href;

export interface SelfTestLine {
  ok: boolean;
  message: string;
}

export interface MicrophoneSelfTest {
  /** The microphone is heard and the engine dictation uses can write it down. */
  works: boolean;
  /** What was tested, each with its own answer: the microphone, then speech-to-text. */
  lines: SelfTestLine[];
}

const reason = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const failed = (message: string): { line: SelfTestLine } => ({ line: { ok: false, message } });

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

/** The clip is left out when nothing could be heard; undefined when `signal` ended it. */
async function capture(
  mimeTypes: readonly string[] | undefined,
  signal: AbortSignal,
): Promise<{ line: SelfTestLine; clip?: Blob } | undefined> {
  const source = resolveVoiceCapture();
  const mimeType = source?.selectMimeType(mimeTypes);
  const explain = async (cause: unknown) =>
    failed(diagnoseMicrophone(cause, await readMicrophoneSurroundings()).message);
  if (!source || !mimeType) return explain(null);
  let opened: Awaited<ReturnType<typeof source.open>>;
  try {
    opened = await source.open(mimeType, () => !signal.aborted);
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
    return failed(`Could not record: ${reason(cause)}`);
  } finally {
    stopListening?.();
    stopMediaStream(opened.stream);
  }
  if (signal.aborted) return undefined;
  const name = opened.microphone || 'The microphone';
  return loudest < HEARD_PEAK
    ? failed(`${name} opened, but nothing was heard. Unmute it, speak, and test again.`)
    : { line: { ok: true, message: `${name} works.` }, clip };
}

async function askGateway(
  engine: VoiceEngine,
  clip: () => Promise<Blob> | Blob,
  signal: AbortSignal,
): Promise<SelfTestLine> {
  try {
    const transcribe = await engine.prepare();
    await transcribe?.(await clip(), {}, undefined, signal);
    return { ok: true, message: "The gateway's speech-to-text answered." };
  } catch (cause) {
    return { ok: false, message: `The gateway's speech-to-text failed: ${reason(cause)}` };
  }
}

async function askDevice(engine: VoiceEngine): Promise<SelfTestLine> {
  try {
    return (await engine.prepare())
      ? { ok: true, message: 'On-device speech-to-text is downloaded.' }
      : { ok: false, message: 'On-device speech-to-text is not downloaded yet.' };
  } catch (cause) {
    return { ok: false, message: `On-device speech-to-text failed: ${reason(cause)}` };
  }
}

async function sampleClip(): Promise<Blob> {
  const answer = await fetch(SAMPLE_CLIP_URL);
  if (!answer.ok) throw new Error(`the sample clip did not load (HTTP ${answer.status})`);
  return new Blob([await answer.arrayBuffer()], { type: 'audio/wav' });
}

/** Never throws: whatever goes wrong is the answer. Undefined when `signal` ended it. */
export async function testMicrophone(
  speech: GatewayVoiceSttCapability | undefined,
  signal: AbortSignal,
): Promise<MicrophoneSelfTest | undefined> {
  const engines = availableVoiceEngines(speech);
  const used = selectVoiceEngine(engines);
  const heard = await capture(used?.acceptedMimeTypes, signal);
  if (!heard) return undefined;
  const { line, clip } = heard;
  if (!clip) return { works: false, lines: [line] };
  const lines = [line];
  if (used?.id === 'gateway') lines.push(await askGateway(used, () => clip, signal));
  else if (used) lines.push(await askDevice(used));
  else lines.push({ ok: false, message: 'No speech-to-text is set up for dictation.' });
  const works = lines.every(({ ok }) => ok);
  // With On device chosen, the voice stays here: the gateway is asked with a sample instead.
  const gatewayEngine = engines.find(({ id }) => id === 'gateway');
  if (gatewayEngine && used !== gatewayEngine)
    lines.push(await askGateway(gatewayEngine, sampleClip, signal));
  return signal.aborted ? undefined : { works, lines };
}
