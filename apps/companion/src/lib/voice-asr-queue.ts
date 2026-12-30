let queue: Promise<void> = Promise.resolve();

/**
 * Runs one on-device ASR task at a time, whichever engine it uses. Sherpa has a single native
 * recognizer, and two loaded models would double the memory a phone has to find.
 */
export async function runSerializedVoiceAsr<T>(task: () => Promise<T>): Promise<T> {
  const previous = queue;
  let release!: () => void;
  queue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}
