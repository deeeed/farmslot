import { shellQuote } from '../../core/tmux.js';
import { BLIND_REVIEW_PROFILE } from '../../prepare/prepare-profile-config.js';

/**
 * The context a prepare's deps, preflight, health and unlock hooks see, as shell commands: the
 * selected profile and the flow type. A project script can then branch on what the prepare is for
 * (a dev run's runtime vs a review's checkout) instead of declaring per-profile hooks. A flowless
 * prepare (recycle, keep-warm release) unsets the flow type, so a value inherited from the
 * gateway's environment never reaches the hook. A blind review's hooks are also told to install no
 * skills: its worker reads none.
 */
export function prepareHookEnvExports(profile: string, flowType?: string): string[] {
  return [
    `export FARMSLOT_PREPARE_PROFILE=${shellQuote(profile)}`,
    flowType ? `export FARMSLOT_FLOW_TYPE=${shellQuote(flowType)}` : 'unset FARMSLOT_FLOW_TYPE',
    ...(profile === BLIND_REVIEW_PROFILE
      ? ['export FARMSLOT_BLIND_NO_SKILLS=1', 'export SKILLS_SKIP_POSTINSTALL=1']
      : []),
  ];
}
