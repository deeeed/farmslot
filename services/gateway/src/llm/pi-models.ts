// llm/pi-models.ts: the one pi-ai model collection every gateway LLM call uses.
import { InMemoryCredentialStore, type MutableModels as PiModels } from '@earendil-works/pi-ai';

import { lazyImport } from '../core/lazy-import.js';

import { registerCodexAstra } from './codex-astra.js';
import { registerCodexLb } from './codex-lb.js';
import { registerLiteLlm } from './litellm.js';
import { registerPiCustomProviders } from './pi-custom-providers.js';

// pi-ai ≥0.82 replaces the module-level getModel/completeSimple/streamSimple
// functions with a Models collection. One lazily-created collection with every
// built-in provider registered serves all calls. API-key providers get their
// auth through the per-call `apiKey` stream option; OAUTH-ONLY providers
// (openai-codex) IGNORE that override — pi-ai honors it only for providers
// with an apiKey auth handler — so their credentials must be seeded into the
// collection's store (see ensureOAuthCredentialSeeded). Relying on the
// override alone left the store empty and every codex call failed
// pre-transport with "Provider is not configured" (MANUAL-000101).
// Exported read access is a test seam; production code only writes via
// ensureOAuthCredentialSeeded.
export const piCredentialStore = new InMemoryCredentialStore();
const loadPiModels = lazyImport(() =>
  import('@earendil-works/pi-ai/providers/all').then((mod) => {
    const models = mod.builtinModels({ credentials: piCredentialStore });
    for (const register of [registerCodexAstra, registerCodexLb, registerLiteLlm]) register(models);
    return models;
  }),
);
// Exported so tests can swap a faux provider into the live collection.
export async function piModels(): Promise<PiModels> {
  const models = await loadPiModels();
  try {
    registerPiCustomProviders(models);
  } catch (error) {
    // An unreadable host pool.env must not take the built-in providers down: the custom provider
    // stays unknown, so a call that names it still fails.
    console.error('[llm] custom pi providers were not registered:', error);
  }
  return models;
}

/**
 * Loads the model collection before the first LLM call needs it: compiling the providers blocks
 * the event loop for seconds, once per process. The failure is only logged here because the
 * loader does not keep a rejected load: the first real call loads again and reports its error.
 */
export async function warmPiModels(): Promise<void> {
  try {
    await piModels();
  } catch (error) {
    console.error('[llm] model warm-up failed; the first LLM call loads the models again:', error);
  }
}
