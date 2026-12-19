/** Provider marks bundled under `assets/providers/`. */
export type NativeProviderIcon = 'claude' | 'gemini' | 'openai' | 'cursor' | 'deepseek' | 'pi';

const RUNNER_ICONS: Readonly<Record<string, NativeProviderIcon>> = {
  claude: 'claude',
  codex: 'openai',
  cursor: 'cursor',
  antigravity: 'gemini',
  gemini: 'gemini',
  pi: 'pi',
};

const MODEL_ICONS: readonly [RegExp, NativeProviderIcon][] = [
  [/deepseek/i, 'deepseek'],
  [/claude|anthropic|opus|sonnet|haiku/i, 'claude'],
  [/gemini/i, 'gemini'],
  [/\bgpt|openai|\bo\d/i, 'openai'],
];

/**
 * The provider mark for a session. Runners that pick a vendor's models (Pi, OpenCode) show the
 * model's vendor when it is known; single-vendor runners always show their own mark.
 */
export function nativeProviderIcon(
  runner: string | undefined,
  model: string | undefined,
): NativeProviderIcon | undefined {
  const own = runner ? RUNNER_ICONS[runner.toLowerCase()] : undefined;
  if (own && own !== 'pi') return own;
  const byModel = model ? MODEL_ICONS.find(([pattern]) => pattern.test(model))?.[1] : undefined;
  return byModel ?? own;
}

/** A model id without its gateway or vendor prefix: `litellm/deepseek-v4` reads `deepseek-v4`. */
export function compactModelName(model: string | undefined): string | undefined {
  const name = model?.trim().split('/').pop();
  return name || undefined;
}
