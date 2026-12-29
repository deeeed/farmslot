// What an eval trial ran with that its list row would otherwise leave out, and what changed in it
// from one run of a case to the next. Operator screens of both apps only.
import type { Run } from '../contracts/runs.js';

/** The part of a trial's setup only its full record holds, kept short for a list row. */
export interface EvalTrialSetup {
  /** The Skills override, as `ref@1a2b3c4`, with the snapshot of an edited checkout; absent when the project's own Skills were used. */
  skills?: string;
  /** The harness profile it resolved to, with its extension version. */
  harness?: string;
  /** What the task pinned of each recipe library and of its provider, such as `mm-harness`. */
  libraries?: { name: string; head: string }[];
}

type SetupSource = Partial<
  Pick<Run, 'skillsSourceOverride' | 'harnessProfile'> & {
    engineState?: { evalExperiment?: Partial<EvalExperiment> } | null;
  }
>;
type EvalExperiment = NonNullable<NonNullable<Run['engineState']>['evalExperiment']>;

/** A commit in short, or the version of a `<package>@<version>` head. */
const shortHead = (head: string) =>
  /^[0-9a-f]{40}$/i.test(head) ? head.slice(0, 7) : head.slice(head.lastIndexOf('@') + 1);

/** Null when the record holds none of it. */
export function evalTrialSetup(run: SetupSource): EvalTrialSetup | null {
  const { skillsSourceOverride: skills, harnessProfile: harness } = run;
  const pinned = run.engineState?.evalExperiment?.recipeLibraries?.pinned ?? [];
  const libraries = pinned.flatMap(({ name, head }) =>
    head ? [{ name, head: shortHead(head) }] : [],
  );
  const setup: EvalTrialSetup = {
    ...(skills
      ? {
          skills: `${skills.requestedRef ?? 'local'}@${shortHead(skills.resolvedSha)}${skills.dirty ? ` (edited ${skills.digest.slice(0, 7)})` : ''}`,
        }
      : {}),
    ...(harness
      ? { harness: [harness.id, harness.extensionVersion].filter(Boolean).join(' ') }
      : {}),
    ...(libraries.length ? { libraries } : {}),
  };
  return Object.keys(setup).length ? setup : null;
}
