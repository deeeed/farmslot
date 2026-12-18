import {
  filterNativeSessionSkills,
  type NativeSessionSkillDescriptor,
  type NativeSkillSource,
} from '@farmslot/protocol';

const SOURCE_ORDER: readonly NativeSkillSource[] = ['workspace', 'user', 'bundled', 'runner'];

export interface CompanionSkillsSheetModel {
  visible: NativeSessionSkillDescriptor[];
  sources: NativeSkillSource[];
  activeSource: NativeSkillSource | 'all';
  countLabel: string;
}

export function buildCompanionSkillsSheetModel(
  skills: readonly NativeSessionSkillDescriptor[],
  query: string,
  sourceFilter: NativeSkillSource | 'all',
): CompanionSkillsSheetModel {
  const present = new Set<NativeSkillSource>();
  for (const skill of skills) present.add(skill.source);
  const sources = SOURCE_ORDER.filter((source) => present.has(source));
  const activeSource =
    sourceFilter !== 'all' && !sources.includes(sourceFilter) ? 'all' : sourceFilter;
  const visible = filterNativeSessionSkills(skills, query, activeSource);
  const countLabel =
    visible.length === skills.length ? `${skills.length}` : `${visible.length} of ${skills.length}`;
  return { visible, sources, activeSource, countLabel };
}

export function toggleSkillChoice(chosen: readonly string[], name: string): string[] {
  return chosen.includes(name) ? chosen.filter((item) => item !== name) : [...chosen, name];
}

/**
 * Direct execute action for a single skill row in Companion: invokes `onRun` when supplied,
 * otherwise prefills the composer via `onInsert` with `/name` or `/name <args>`.
 */
export function dispatchCompanionSkillRun(
  name: string,
  args: string | undefined,
  handlers: {
    onRun?: (name: string, args?: string) => void;
    onInsert: (names: readonly string[]) => void;
  },
): void {
  const trimmedArgs = args?.trim() || undefined;
  if (handlers.onRun) {
    handlers.onRun(name, trimmedArgs);
    return;
  }
  handlers.onInsert([trimmedArgs ? `${name} ${trimmedArgs}` : name]);
}
