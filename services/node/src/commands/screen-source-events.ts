// Tells a control session that its capture source changed geometry or went away, so a finger
// held through the old picture is lifted at once instead of on the next (refused) input.

type GenerationListener = (targetKey: string) => void;

const listeners = new Set<GenerationListener>();

export function onSourceGeneration(listener: GenerationListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifySourceGeneration(targetKey: string): void {
  for (const listener of listeners) listener(targetKey);
}
