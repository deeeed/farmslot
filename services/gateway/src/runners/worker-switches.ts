// Launch switches a worker's run decides, in the shape its runner takes them.
import {
  modelQuestionsOffByRunner,
  type ModelQuestionsSwitch,
  noSkillsArgsByRunner,
} from '@farmslot/agent-runtime/native/model-questions';

import { shellQuote } from '../core/tmux.js';
import type { BlindTrialWorkerBoundary } from '../evals/blind-git.js';

const modelQuestionSwitches: Readonly<Partial<Record<string, ModelQuestionsSwitch>>> =
  modelQuestionsOffByRunner;

const noSkillsArgs: Readonly<Partial<Record<string, readonly string[]>>> = noSkillsArgsByRunner;

const BLIND_CLAUDE_DISALLOWED_TOOLS = ['WebSearch', 'WebFetch'] as const;

/** A worker's switches: no question tool; no web tools in blind trials; no skills in blind review trials. */
export function workerSwitchArgs(
  runner: string,
  opts: { modelQuestions?: 'off'; blindTrialBoundary?: BlindTrialWorkerBoundary },
): string {
  const args = opts.blindTrialBoundary?.noSkills ? (noSkillsArgs[runner] ?? []) : [];
  const skills = args.map((arg) => ` ${shellQuote(arg)}`).join('');
  if (runner === 'claude' && opts.blindTrialBoundary) {
    const base = opts.modelQuestions === 'off' ? (modelQuestionSwitches.claude?.args ?? []) : [];
    // Combine into one --disallowedTools flag; `--settings` always follows on Claude launches.
    const disallowed = base.length
      ? [...base, ...BLIND_CLAUDE_DISALLOWED_TOOLS]
      : ['--disallowedTools', ...BLIND_CLAUDE_DISALLOWED_TOOLS];
    return ` ${disallowed.map(shellQuote).join(' ')}${skills}`;
  }
  return `${modelQuestionsArgs(runner, opts.modelQuestions)}${skills}`;
}

/** Shell words that remove the model's own question tool, with a leading space, or ''. */
export function modelQuestionsArgs(runner: string, modelQuestions?: 'off'): string {
  const args = modelQuestions === 'off' ? modelQuestionSwitches[runner]?.args : undefined;
  return args?.length ? ` ${args.map(shellQuote).join(' ')}` : '';
}

/** The runner's environment that removes the model's own question tool. */
export function modelQuestionsEnvironment(
  runner: string,
  modelQuestions?: 'off',
): Readonly<Record<string, string>> {
  return (modelQuestions === 'off' && modelQuestionSwitches[runner]?.environment) || {};
}
