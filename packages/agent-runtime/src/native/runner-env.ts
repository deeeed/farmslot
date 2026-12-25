/**
 * Per-runner ambient credential and config environment variables cleared when binding a runner to
 * a named profile (`registry.ts`), and tracked by `currentRuntimeEnvFingerprint` (`runtime-build.ts`)
 * so idle supervisors recycle automatically when provider credentials drift.
 */
export const NATIVE_RUNNER_UNSET_ENV = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_LB_API_KEY', 'OPENAI_BASE_URL'],
  claude: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  ],
  cursor: [
    'CURSOR_API_KEY',
    'CURSOR_AUTH_TOKEN',
    'CURSOR_CONFIG_DIR',
    'CURSOR_DATA_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
  ],
  grok: ['GROK_API_KEY', 'XAI_API_KEY'],
  opencode: ['OPENCODE_AUTH_CONTENT'],
  pi: [],
  antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
} as const satisfies Record<string, readonly string[]>;

export const NATIVE_RUNNER_CREDENTIAL_ENV_KEYS: ReadonlySet<string> = new Set(
  Object.values(NATIVE_RUNNER_UNSET_ENV).flat(),
);
