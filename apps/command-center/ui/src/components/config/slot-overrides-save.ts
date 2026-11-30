import {
  type ConfigSlotUpdateParams,
  type SlotFixtureOverrides,
  slotFixtureOverridesProblems,
  type SlotTemplateVars,
  slotTemplateVarsProblems,
} from '@farmslot/protocol';

/** Parses one JSON-object textarea; the protocol check names what the gateway would refuse. */
export function parseSlotOverrideMap(
  text: string,
  problemsOf: (raw: unknown) => string[],
): Record<string, string> {
  const raw: unknown = text.trim() ? JSON.parse(text) : {};
  const problems = problemsOf(raw);
  if (problems.length > 0) throw new Error(problems.join('; '));
  return raw as Record<string, string>;
}

export function canonicalSlotOverrideMap(map: Record<string, string> | undefined): string {
  const entries = Object.entries(map ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

export type PlanSlotOverridesSaveResult =
  | { kind: 'noop' }
  | { kind: 'conflict'; conflictKey: string; message: string }
  | { kind: 'update'; update: ConfigSlotUpdateParams['update'] };

/**
 * Computes a minimal `config.slot.update` patch containing only the maps the operator
 * actually changed, and detects external concurrent edits to any map currently being edited.
 */
export function planSlotOverridesSave(input: {
  overridesText: string;
  varsText: string;
  initialOverrides?: SlotFixtureOverrides;
  initialVars?: SlotTemplateVars;
  initialOverridesCanonical: string;
  initialVarsCanonical: string;
  liveOverrides?: SlotFixtureOverrides;
  liveVars?: SlotTemplateVars;
  acknowledgedConflictKey: string;
}): PlanSlotOverridesSaveResult {
  const parsedOverrides = parseSlotOverrideMap(input.overridesText, slotFixtureOverridesProblems);
  const parsedVars = parseSlotOverrideMap(input.varsText, slotTemplateVarsProblems);
  const overridesEdited =
    canonicalSlotOverrideMap(parsedOverrides) !== input.initialOverridesCanonical;
  const varsEdited = canonicalSlotOverrideMap(parsedVars) !== input.initialVarsCanonical;
  if (!overridesEdited && !varsEdited) {
    return { kind: 'noop' };
  }
  const liveOverridesCanonical = canonicalSlotOverrideMap(input.liveOverrides);
  const liveVarsCanonical = canonicalSlotOverrideMap(input.liveVars);
  const conflicts: string[] = [];
  if (overridesEdited && liveOverridesCanonical !== input.initialOverridesCanonical) {
    conflicts.push('fixture_overrides');
  }
  if (varsEdited && liveVarsCanonical !== input.initialVarsCanonical) {
    conflicts.push('vars');
  }
  let forceOverwrite = false;
  if (conflicts.length > 0) {
    const conflictKey = `${conflicts.join(',')}|${liveOverridesCanonical}|${liveVarsCanonical}`;
    if (input.acknowledgedConflictKey !== conflictKey) {
      return {
        kind: 'conflict',
        conflictKey,
        message: `${conflicts.join(' and ')} changed in another session while you were editing. Cancel to reload, or click Save again to overwrite.`,
      };
    }
    forceOverwrite = true;
  }
  const expectedOverridesBase = forceOverwrite
    ? (input.liveOverrides ?? {})
    : (input.initialOverrides ??
      (JSON.parse(input.initialOverridesCanonical) as SlotFixtureOverrides));
  const expectedVarsBase = forceOverwrite
    ? (input.liveVars ?? {})
    : (input.initialVars ?? (JSON.parse(input.initialVarsCanonical) as SlotTemplateVars));
  return {
    kind: 'update',
    update: {
      ...(overridesEdited
        ? {
            fixtureOverrides: parsedOverrides,
            expectedFixtureOverrides: expectedOverridesBase,
          }
        : {}),
      ...(varsEdited
        ? {
            vars: parsedVars,
            expectedVars: expectedVarsBase,
          }
        : {}),
    },
  };
}
