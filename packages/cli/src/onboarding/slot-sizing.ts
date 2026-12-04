// onboarding/slot-sizing.ts — CLI slot-count and active-slot override parsing
// for `farmslot project add --slots <spec> --active-slots <spec>`.
import { type PackProject, projectName, projectShortName } from './pack.js';

export const MIN_PROJECT_SLOTS = 1;
export const MAX_PROJECT_SLOTS = 32;

export interface SlotSizingInput {
  slots?: string[];
  activeSlots?: string[];
}

export interface ProjectSlotSizing {
  slots: number;
  activeSlots: number;
}

interface ParsedSpec {
  selector?: string;
  count: number;
  raw: string;
}

function parseSlotSpec(
  raw: string,
  flag: '--slots' | '--active-slots',
  min: number,
  max: number,
  createError: (message: string) => Error,
): ParsedSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw createError(`invalid ${flag} spec ${JSON.stringify(raw)}: expected <N> or <project=N>`);
  }
  const eq = trimmed.indexOf('=');
  let selector: string | undefined;
  let countText: string;
  if (eq === -1) {
    countText = trimmed;
  } else {
    selector = trimmed.slice(0, eq).trim();
    countText = trimmed.slice(eq + 1).trim();
    if (!selector || !countText || countText.includes('=')) {
      throw createError(`invalid ${flag} spec ${JSON.stringify(raw)}: expected <N> or <project=N>`);
    }
  }
  if (!/^\d+$/.test(countText)) {
    throw createError(
      `invalid ${flag} spec ${JSON.stringify(raw)}: count must be an integer between ${min} and ${max}`,
    );
  }
  const count = Number(countText);
  if (!Number.isSafeInteger(count) || count < min || count > max) {
    throw createError(
      `invalid ${flag} spec ${JSON.stringify(raw)}: count must be an integer between ${min} and ${max}`,
    );
  }
  return { selector, count, raw };
}

function resolveOverrides(
  specs: string[] | undefined,
  projects: PackProject[],
  flag: '--slots' | '--active-slots',
  min: number,
  max: number,
  createError: (message: string) => Error,
): Map<string, number> {
  const result = new Map<string, number>();
  const available = projects.map(projectName).join(', ');
  for (const raw of specs ?? []) {
    const parsed = parseSlotSpec(raw, flag, min, max, createError);
    let matched: PackProject;
    if (parsed.selector === undefined) {
      if (projects.length !== 1) {
        throw createError(
          `invalid ${flag} spec ${JSON.stringify(raw)}: bare count requires a single selected project; use <project=N> (available: ${available})`,
        );
      }
      matched = projects[0];
    } else {
      const selector = parsed.selector;
      const matches = projects.filter((proj) => {
        const name = projectName(proj);
        const short = projectShortName(proj);
        return selector === name || selector === short || selector === proj.dir;
      });
      if (matches.length === 0) {
        throw createError(
          `unknown project '${selector}' in ${flag} ${JSON.stringify(raw)} (available: ${available})`,
        );
      }
      if (matches.length > 1) {
        throw createError(
          `ambiguous project '${selector}' in ${flag} ${JSON.stringify(raw)} (matched: ${matches.map(projectName).join(', ')})`,
        );
      }
      matched = matches[0];
    }
    const name = projectName(matched);
    if (result.has(name)) {
      throw createError(`duplicate ${flag} override for project '${name}'`);
    }
    result.set(name, parsed.count);
  }
  return result;
}

/**
 * Resolve per-project slot counts and initially active slot counts for `project add`.
 * Returns a map keyed by canonical project name for every project in `projects`.
 */
export function resolveProjectSlotSizing(
  projects: PackProject[],
  input: SlotSizingInput,
  createError: (message: string) => Error = (message) => new Error(message),
): Map<string, ProjectSlotSizing> {
  const slotOverrides = resolveOverrides(
    input.slots,
    projects,
    '--slots',
    MIN_PROJECT_SLOTS,
    MAX_PROJECT_SLOTS,
    createError,
  );
  const maxAllowedActive = Math.max(MAX_PROJECT_SLOTS, ...projects.map((proj) => proj.slots));
  const activeOverrides = resolveOverrides(
    input.activeSlots,
    projects,
    '--active-slots',
    0,
    maxAllowedActive,
    createError,
  );

  const resolved = new Map<string, ProjectSlotSizing>();
  for (const proj of projects) {
    const name = projectName(proj);
    const slots = slotOverrides.get(name) ?? proj.slots;
    const activeSlots = activeOverrides.get(name) ?? slots;
    if (activeSlots > slots) {
      throw createError(
        `--active-slots for '${name}' (${activeSlots}) cannot exceed slot count (${slots})`,
      );
    }
    resolved.set(name, { slots, activeSlots });
  }
  return resolved;
}
