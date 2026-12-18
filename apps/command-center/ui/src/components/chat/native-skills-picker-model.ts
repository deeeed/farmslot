export const NATIVE_SKILLS_APPLY_EVENT = 'native-skills-apply';

export interface NativeSkillsApplyDetail {
  names: string[];
  /** `turn` inserts tokens into the draft; `session` sends one attach message. */
  mode: 'turn' | 'session';
}

export function isNativeSkillsApplyDetail(value: unknown): value is NativeSkillsApplyDetail {
  if (!value || typeof value !== 'object') return false;
  const { names, mode } = value as Partial<NativeSkillsApplyDetail>;
  return (
    (mode === 'turn' || mode === 'session') &&
    Array.isArray(names) &&
    names.length > 0 &&
    names.every((name) => typeof name === 'string' && name.trim().length > 0)
  );
}
