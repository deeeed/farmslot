import { isAbsolute, normalize } from 'node:path';

/**
 * A blind eval trial's worker boundary (ADR-030 Amendment 7). Gateway-owned: the host starts the
 * worker under this capsule or not at all, and the launch digest binds it, so a saved
 * conversation cannot resume outside its capsule.
 */
export interface NativeWorkerBlindBoundary {
  /** The trial's capsule on this node. `boundary/` inside it holds everything the launch uses. */
  capsule: string;
  /**
   * Always false: no eval trial runs under macOS Seatbelt (ADR-030 Amendment 11). It stays on the
   * wire because native hosts from before the amendment require it.
   */
  seatbelt: false;
  /** Every name the worker may receive. All other host and launch values are dropped. */
  environmentNames: string[];
  /** Boundary values that win over host and launch values. Never a credential. */
  environment: Record<string, string>;
  /** Names of which one must carry the worker's model login, when the runner needs one. */
  authEnvironment?: string[];
  /** The Claude home this launch configures: a login stored there counts too. */
  storedLoginHome?: string;
}

const NAME = /^[A-Z_][A-Z0-9_]*$/;
const FIELDS = [
  'capsule',
  'seatbelt',
  'environmentNames',
  'environment',
  'authEnvironment',
  'storedLoginHome',
];

const hostPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  isAbsolute(value) &&
  normalize(value) === value &&
  !value.endsWith('/') &&
  !value.includes('\0');

const names = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((name) => typeof name === 'string' && NAME.test(name));

export function decodeNativeWorkerBlindBoundary(value: unknown): NativeWorkerBlindBoundary {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid native worker blind boundary');
  if (Object.keys(value).some((key) => !FIELDS.includes(key)))
    throw new Error('Unsupported native worker blind boundary field');
  const { capsule, seatbelt, environmentNames, environment, authEnvironment, storedLoginHome } =
    value as Partial<Record<string, unknown>>;
  if (!hostPath(capsule))
    throw new Error('Native worker blind capsule must be a normalized absolute path');
  if (seatbelt === true) throw new Error('Blind eval trials no longer run under macOS Seatbelt');
  if (seatbelt !== undefined && seatbelt !== false)
    throw new Error('Invalid native worker blind boundary seatbelt');
  if (!names(environmentNames)) throw new Error('Invalid native worker blind environment names');
  if (authEnvironment !== undefined && !names(authEnvironment))
    throw new Error('Invalid native worker blind login names');
  if (storedLoginHome !== undefined && !hostPath(storedLoginHome))
    throw new Error('Native worker blind login home must be a normalized absolute path');
  if (!environment || typeof environment !== 'object' || Array.isArray(environment))
    throw new Error('Invalid native worker blind environment');
  const values: Record<string, string> = {};
  for (const [name, item] of Object.entries(environment)) {
    if (!environmentNames.includes(name) || typeof item !== 'string' || item.includes('\0'))
      throw new Error('Invalid native worker blind environment');
    values[name] = item;
  }
  return {
    capsule,
    seatbelt: false,
    environmentNames,
    environment: values,
    ...(authEnvironment ? { authEnvironment } : {}),
    ...(storedLoginHome ? { storedLoginHome } : {}),
  };
}

/** The boundary as the launch digest binds it, independent of list order. */
export function blindBoundaryIdentity(blind: NativeWorkerBlindBoundary) {
  return {
    capsule: blind.capsule,
    seatbelt: blind.seatbelt,
    environmentNames: [...new Set(blind.environmentNames)].sort(),
    environment: Object.entries(blind.environment).sort(([a], [b]) => a.localeCompare(b)),
    authEnvironment: [...new Set(blind.authEnvironment ?? [])].sort(),
    storedLoginHome: blind.storedLoginHome ?? null,
  };
}
