export interface ModelQuestionsSwitch {
  args?: readonly string[];
  environment?: Readonly<Record<string, string>>;
}

/** An omitted launch switch leaves the model's question tool enabled. */
export function effectiveModelQuestions(setting?: 'off'): 'on' | 'off' {
  return setting ?? 'on';
}

/** OpenCode's permission rule that removes its `question` tool. */
export const opencodeQuestionPermission = { question: 'deny' } as const;

/**
 * Launch switches, by runner, that remove only the model's own ask-the-operator tool, for runs
 * no operator watches. Operator input (terminal send, native steer, queued follow-ups) never
 * goes through that tool and keeps working. Pi has no such tool; Cursor has no switch.
 * Both the native and the terminal (tmux) launches read this table.
 */
export const modelQuestionsOffByRunner = {
  // Variadic: another option must follow, or a prompt after it is read as a tool name.
  claude: { args: ['--disallowedTools', 'AskUserQuestion'] },
  // A TOML struct; Codex rejects a bare boolean. A root option, so it may precede a subcommand.
  codex: { args: ['--config', 'tools.experimental_request_user_input={enabled=false}'] },
  grok: { environment: { GROK_ASK_USER_QUESTION: '0' } },
  // Merges with the project's own permission rules.
  opencode: { environment: { OPENCODE_PERMISSION: JSON.stringify(opencodeQuestionPermission) } },
} as const satisfies Record<string, ModelQuestionsSwitch>;

/**
 * Launch arguments, by runner, that load no skill from the operator's home or the checkout, for a
 * blind review trial (`FARMSLOT_BLIND_NO_SKILLS`). Codex reads `~/.agents/skills` whatever its
 * `CODEX_HOME`, and still loads one that a prompt names as `$skill`. Claude's first switch also turns
 * off `/compact`; its automatic compaction stays. Its second leaves out the operator's own
 * `~/.claude/CLAUDE.md`, rules and settings, which the first still loads; the login is not a setting.
 */
export const noSkillsArgsByRunner = {
  claude: ['--disable-slash-commands', '--setting-sources', 'project'],
  codex: ['--config', 'skills.include_instructions=false'],
  pi: ['--no-skills'],
} as const satisfies Record<string, readonly string[]>;

export const blindNoSkills = (env: NodeJS.ProcessEnv | undefined): boolean =>
  env?.FARMSLOT_BLIND_NO_SKILLS === '1';
