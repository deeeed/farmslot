import { createAcpAdapter } from './acp.js';
import { opencodeQuestionPermission } from './model-questions.js';
import { configureOpenCodeModel } from './opencode-model.js';
import { runsToolsUnasked } from './review-sandbox.js';
import type { NativeAdapterOptions } from './types.js';

/**
 * OpenCode runs its tools without asking unless its permission rules say otherwise. The
 * sandboxed tier asks for every tool through native approvals. Other tiers keep OpenCode's
 * own rules, as the tmux launch does: an `allow` override would also lift its asks for `.env`
 * reads and writes outside the workspace, and the user's denies. A run with model questions
 * off also denies the `question` tool.
 */
export function opencodeEnvironment(options: NativeAdapterOptions): Record<string, string> {
  const permission = {
    ...(runsToolsUnasked(options) ? {} : { '*': 'ask' }),
    ...(options.modelQuestions === 'off' ? opencodeQuestionPermission : {}),
    ...(options.filesystemPolicy
      ? {
          // Deny unspecified external directories so replacing a scalar account deny
          // cannot turn it into an ask. OpenCode still merges explicit account path rules;
          // these grants add the frozen inputs and task, not new unrelated directories.
          // Ordinary sessions continue to use the account's own directory policy.
          external_directory: {
            '*': 'deny',
            ...Object.fromEntries(
              [
                ...options.filesystemPolicy.readOnlyRoots,
                ...options.filesystemPolicy.writableRoots,
              ].map((root) => [root + '/*', 'allow']),
            ),
          },
        }
      : {}),
  };
  return {
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    ...(options.filesystemPolicy ? { OPENCODE_DISABLE_PROJECT_CONFIG: 'true' } : {}),
    ...(Object.keys(permission).length ? { OPENCODE_PERMISSION: JSON.stringify(permission) } : {}),
  };
}

export const opencodeNativeAdapter = createAcpAdapter({
  authMethod: 'opencode-login',
  configureModel: configureOpenCodeModel,
  args: () => ['acp'],
  environment: opencodeEnvironment,
  modes: ['default'],
});
