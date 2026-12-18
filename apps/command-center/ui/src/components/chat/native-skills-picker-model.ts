import type { NativeSessionSkillDescriptor, NativeSkillSource } from '@farmslot/protocol';

export const NATIVE_SKILLS_APPLY_EVENT = 'native-skills-apply';
export const NATIVE_SKILLS_CLOSE_EVENT = 'native-skills-close';

export interface NativeSkillsApplyDetail {
  names: string[];
  /**
   * `turn` inserts `/skill` tokens into the draft;
   * `session` sends one attach message keeping skills for the session;
   * `run` invokes a single skill directly (submit or prefill composer with optional args).
   */
  mode: 'turn' | 'session' | 'run';
  /** Optional arguments for direct skill execution (`mode: 'run'`). */
  args?: string;
  /** When true with `mode: 'run'`, prefill the composer instead of submitting immediately. */
  prefill?: boolean;
}

const SOURCE_ORDER: readonly NativeSkillSource[] = ['workspace', 'user', 'bundled', 'runner'];

/** Distinct skill origin scopes present in `skills`, in canonical display order. */
export function availableSkillSources(
  skills: readonly NativeSessionSkillDescriptor[],
): NativeSkillSource[] {
  const present = new Set<NativeSkillSource>();
  for (const skill of skills) present.add(skill.source);
  return SOURCE_ORDER.filter((source) => present.has(source));
}

export function isNativeSkillsApplyDetail(value: unknown): value is NativeSkillsApplyDetail {
  if (!value || typeof value !== 'object') return false;
  const { names, mode, args, prefill } = value as Partial<NativeSkillsApplyDetail>;
  if (mode !== 'turn' && mode !== 'session' && mode !== 'run') return false;
  if (!Array.isArray(names) || names.length === 0) return false;
  if (!names.every((name) => typeof name === 'string' && name.trim().length > 0)) return false;
  if (mode === 'run' && names.length !== 1) return false;
  if (args !== undefined && typeof args !== 'string') return false;
  if (prefill !== undefined && typeof prefill !== 'boolean') return false;
  return true;
}
