export type NativeSessionCommandSource = 'skill' | 'runner';

/** A slash command or skill advertised by a native runner or discovered in the session workspace. */
export interface NativeSessionAdvertisedCommand {
  /** Command token without leading '/', e.g. 'brainstorm', 'skill:foo', 'compact'. */
  name: string;
  description?: string;
  argumentHint?: string;
  source: NativeSessionCommandSource;
}
