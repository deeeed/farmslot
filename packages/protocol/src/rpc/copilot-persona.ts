import { type CopilotConfigureParams, DEFAULT_COPILOT_DISPLAY_NAME } from './copilot-runtime.js';

/**
 * Persona editing rules for `copilot.configure`. Kept apart from the runtime contract so the
 * cold-start bundle (which only needs `copilotDisplayName`) does not carry editor validation.
 */
export const COPILOT_DISPLAY_NAME_MAX = 32;
export const COPILOT_PINNED_SKILLS_MAX = 12;
const COPILOT_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;

export function isCopilotSkillName(value: unknown): value is string {
  return typeof value === 'string' && COPILOT_SKILL_NAME_RE.test(value);
}

/** Validates persona fields from `copilot.configure`; `undefined` keeps the current value. */
export function parseCopilotPersonaUpdate(
  params: Pick<CopilotConfigureParams, 'displayName' | 'pinnedSkills'>,
): { displayName?: string | null; pinnedSkills?: string[] | null } {
  const update: { displayName?: string | null; pinnedSkills?: string[] | null } = {};
  if (params.displayName !== undefined) {
    if (params.displayName === null) update.displayName = null;
    else {
      const name = typeof params.displayName === 'string' ? params.displayName.trim() : '';
      if (!name || name.length > COPILOT_DISPLAY_NAME_MAX || /[\r\n\t]/.test(name))
        throw new Error(`displayName must be 1-${COPILOT_DISPLAY_NAME_MAX} characters on one line`);
      update.displayName = name === DEFAULT_COPILOT_DISPLAY_NAME ? null : name;
    }
  }
  if (params.pinnedSkills !== undefined) {
    if (params.pinnedSkills === null) update.pinnedSkills = null;
    else {
      if (
        !Array.isArray(params.pinnedSkills) ||
        params.pinnedSkills.length > COPILOT_PINNED_SKILLS_MAX
      )
        throw new Error(
          `pinnedSkills must be a list of at most ${COPILOT_PINNED_SKILLS_MAX} skills`,
        );
      const skills = [...new Set(params.pinnedSkills)];
      const invalid = skills.find((skill) => !isCopilotSkillName(skill));
      if (invalid !== undefined) throw new Error(`Invalid skill name: ${String(invalid)}`);
      update.pinnedSkills = skills.length ? skills : null;
    }
  }
  return update;
}
