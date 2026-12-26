import type { PrivacyTier } from '@farmslot/protocol';

/** An omitted field keeps the session's setting; null returns it to the runner's default. */
export interface SessionModelTarget {
  model?: string | null;
  effort?: string | null;
  /** The setting the change was checked against; another one by now refuses the change. */
  expected?: { model: string | null; effort: string | null };
}

/** What a session resumes on after its runner stops: another account, or another model. */
export type BetweenTurnsRequest = { owner: string; id: string } & (
  | {
      method: 'switchProfile';
      profileId?: string | null;
      accountContextId?: string;
      privacyTier?: PrivacyTier;
    }
  | ({ method: 'setModel' } & SessionModelTarget)
);

const invalid = (message: string) => Object.assign(new Error(message), { code: 'INVALID_PARAMS' });

function setting(value: unknown, name: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim())
    throw invalid(`${name} must be a nonempty string or null`);
  return value.trim();
}

/** Reads a model change from request parameters, at the route and again at the host. */
export function parseSessionModelTarget(params: Record<string, unknown>): SessionModelTarget {
  if (params.model === undefined && params.effort === undefined)
    throw invalid('Choose a model or an effort to change');
  const { expected } = params;
  if (expected !== undefined && (typeof expected !== 'object' || expected === null))
    throw invalid('expected must name a model and an effort');
  return {
    ...(params.model !== undefined ? { model: setting(params.model, 'model') } : {}),
    ...(params.effort !== undefined ? { effort: setting(params.effort, 'effort') } : {}),
    ...(expected
      ? {
          expected: {
            model: setting('model' in expected ? expected.model : undefined, 'expected.model'),
            effort: setting('effort' in expected ? expected.effort : undefined, 'expected.effort'),
          },
        }
      : {}),
  };
}
