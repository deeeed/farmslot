export type NativeSessionCommandSource = 'skill' | 'runner';

/** Where an installed or advertised skill originated. */
export type NativeSkillSource = 'workspace' | 'user' | 'bundled' | 'runner';

/** Maximum character length for a projected skill description. */
export const NATIVE_SKILL_DESCRIPTION_MAX_CHARS = 200;

/** Maximum character length for a projected command/skill argument hint. */
export const NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS = 80;

/** A slash command or skill advertised by a native runner or discovered in the session workspace. */
export interface NativeSessionAdvertisedCommand {
  /** Command token without leading '/', e.g. 'brainstorm', 'skill:foo', 'compact'. */
  name: string;
  description?: string;
  argumentHint?: string;
  source: NativeSessionCommandSource;
  /** Origin scope for skills (`workspace`, `user`, `bundled`, or `runner`). */
  skillSource?: NativeSkillSource;
}

/** Bounded skill metadata projected for Chat and Companion skill browsers. */
export interface NativeSessionSkillDescriptor {
  /** Skill token without leading '/', e.g. 'brainstorm', 'skill:foo'. */
  name: string;
  /** Bounded single-line description parsed from YAML frontmatter or runner metadata. */
  description?: string;
  argumentHint?: string;
  /** Origin scope (`workspace`, `user`, `bundled`, or `runner`). */
  source: NativeSkillSource;
}
