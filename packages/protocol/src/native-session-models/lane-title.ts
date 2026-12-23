import type { NativeSessionHierarchy } from '../rpc/native-session-links.js';

interface LaneTitleSession {
  id: string;
  name?: string;
  hierarchy?: Pick<NativeSessionHierarchy, 'laneLabel'>;
}

/** `Lane 248`, `Spike 212`, `track1`: a number that says nothing about the work. */
const NUMBERED_LANE = /^(?:lane|spike|track)\s*\d+/iu;

const isBareLaneLabel = (label: string) => label.replace(NUMBERED_LANE, '') === '';

/**
 * What a child lane's row reads. A bare numbered label is followed by the session's own name; a
 * label that already describes the work stands alone.
 */
export function laneDisplayTitle({ id, name, hierarchy }: LaneTitleSession): string {
  const label = hierarchy?.laneLabel?.trim() ?? '';
  const own = name?.trim() ?? '';
  if (!label) return own || id.slice(0, 8);
  if (!own || !isBareLaneLabel(label)) return label;
  // The name may repeat the label, as in `lane 248` or `Lane 248: fix the simulator window`.
  const [numbered] = NUMBERED_LANE.exec(own) ?? [''];
  const same = (value: string) => value.toLowerCase().replace(/\s/gu, '');
  if (same(numbered) !== same(label)) return `${label}: ${own}`;
  return own === numbered ? label : own;
}

/**
 * A renamed session's place in its tree. The lane label keeps only its number, as the description
 * after it would go on hiding the new name.
 */
export function hierarchyAfterRename(hierarchy: NativeSessionHierarchy): NativeSessionHierarchy {
  const { laneLabel, ...rest } = hierarchy;
  const [numbered] = NUMBERED_LANE.exec(laneLabel?.trim() ?? '') ?? [];
  return numbered ? { ...rest, laneLabel: numbered } : rest;
}
