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

/** A worker's switches: no question tool; no skills or operator instructions in a blind review trial. */
export function workerSwitchArgs(
  runner: string,
  opts: { modelQuestions?: 'off'; blindTrialBoundary?: BlindTrialWorkerBoundary },
): string {
  const args = opts.blindTrialBoundary?.noSkills ? (noSkillsArgs[runner] ?? []) : [];
  const skills = args.map((arg) => ` ${shellQuote(arg)}`).join('');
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
