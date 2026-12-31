import {
  COMPUTER_USE_POLICIES,
  COMPUTER_USE_TOOLS,
  type ComputerUseApp,
  type ComputerUseDriverPin,
  type ComputerUsePolicy,
  type ComputerUseProfile,
  type ComputerUseRefusal,
  type ComputerUseTool,
  type ProjectComputerUseConfig,
} from '../contracts/computer-use.js';

type Raw = Record<string, unknown>;

const PROFILE_ID = /^[a-z][a-z0-9-]*$/;
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const DURATION = /^([1-9][0-9]{0,4})(s|m)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SLOT_EXECUTABLE = '{{repo}}/';

function isObject(value: unknown): value is Raw {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value: Raw, allowed: readonly string[], field: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${field} does not accept ${unknown.join(', ')}`);
}

export function isComputerUseTool(value: unknown): value is ComputerUseTool {
  return COMPUTER_USE_TOOLS.includes(value as ComputerUseTool);
}

function parseApp(value: unknown, field: string): ComputerUseApp {
  if (!isObject(value)) throw new Error(`${field} must be an object`);
  onlyKeys(value, ['bundle_id', 'executable'], field);
  const { bundle_id: bundleId, executable } = value;
  // The driver accepts exactly one key per entry; two keys would stop the daemon from starting.
  if ((bundleId === undefined) === (executable === undefined))
    throw new Error(`${field} must name exactly one of bundle_id or executable`);
  if (executable === undefined) {
    if (typeof bundleId !== 'string' || !BUNDLE_ID.test(bundleId))
      throw new Error(`${field}.bundle_id is invalid`);
    return { bundleId };
  }
  if (
    typeof executable !== 'string' ||
    !executable.startsWith(SLOT_EXECUTABLE) ||
    !/\.app\/Contents\/MacOS\/[^/]+$/.test(executable) ||
    executable.split('/').includes('..')
  )
    throw new Error(
      `${field}.executable must be an app executable under ${SLOT_EXECUTABLE} (…/Name.app/Contents/MacOS/Name)`,
    );
  return { executable };
}

function parseDuration(value: unknown, field: string): number {
  const match = typeof value === 'string' ? DURATION.exec(value) : null;
  if (!match) throw new Error(`${field} must be a duration such as "90s" or "15m"`);
  return Number(match[1]) * (match[2] === 'm' ? 60_000 : 1_000);
}

function parsePreconditions(value: unknown, field: string): ComputerUseProfile['preconditions'] {
  if (value === undefined) return { audioInput: false, microphone: false };
  if (!isObject(value)) throw new Error(`${field} must be an object`);
  onlyKeys(value, ['audio_input', 'microphone'], field);
  for (const [key, flag] of Object.entries(value))
    if (typeof flag !== 'boolean') throw new Error(`${field}.${key} must be true or false`);
  return { audioInput: value.audio_input === true, microphone: value.microphone === true };
}

function parseProfile(value: unknown, field: string): ComputerUseProfile {
  if (!isObject(value)) throw new Error(`${field} must be an object`);
  onlyKeys(
    value,
    ['allowed_apps', 'allowed_tools', 'desktop', 'expires_after', 'idle_timeout', 'preconditions'],
    field,
  );
  const { allowed_apps: apps, allowed_tools: tools, desktop } = value;
  if (!Array.isArray(apps) || apps.length === 0)
    throw new Error(`${field}.allowed_apps must name at least one app`);
  if (!Array.isArray(tools) || tools.length === 0)
    throw new Error(`${field}.allowed_tools must name at least one tool`);
  const allowedTools = tools.map((tool) => {
    if (!isComputerUseTool(tool))
      throw new Error(
        `${field}.allowed_tools does not accept "${String(tool)}"; use ${COMPUTER_USE_TOOLS.join(', ')}`,
      );
    return tool;
  });
  if (desktop !== undefined && !(isObject(desktop) && desktop.display === false))
    throw new Error(`${field}.desktop.display must be false`);
  return {
    allowedApps: apps.map((app, index) => parseApp(app, `${field}.allowed_apps.${index}`)),
    allowedTools: [...new Set(allowedTools)],
    expiresAfterMs: parseDuration(value.expires_after, `${field}.expires_after`),
    idleTimeoutMs: parseDuration(value.idle_timeout, `${field}.idle_timeout`),
    preconditions: parsePreconditions(value.preconditions, `${field}.preconditions`),
  };
}

/** Parse a project's `computer_use` block. Throws on anything the schema would refuse. */
export function parseProjectComputerUse(
  raw: unknown,
  source: string,
): ProjectComputerUseConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) throw new Error(`${source} must be an object`);
  const profiles: ProjectComputerUseConfig = {};
  for (const [id, profile] of Object.entries(raw)) {
    if (!PROFILE_ID.test(id)) throw new Error(`${source}: profile id "${id}" is invalid`);
    profiles[id] = parseProfile(profile, `${source}.${id}`);
  }
  return profiles;
}

/** A pool file's `computer_use.policy`; absent is `off`. */
export function parseComputerUsePolicy(raw: unknown, source: string): ComputerUsePolicy {
  if (raw === undefined) return 'off';
  if (!isObject(raw)) throw new Error(`${source} must be an object`);
  onlyKeys(raw, ['policy'], source);
  if (!COMPUTER_USE_POLICIES.includes(raw.policy as ComputerUsePolicy))
    throw new Error(`${source}.policy must be ${COMPUTER_USE_POLICIES.join(', ')}`);
  return raw.policy as ComputerUsePolicy;
}

export function parseComputerUseDriverPin(raw: unknown): ComputerUseDriverPin {
  if (!isObject(raw)) throw new Error('cua-driver pin must be an object');
  const { version, url, archiveSha256, executableSha256, teamId } = raw;
  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    typeof url !== 'string' ||
    !url.startsWith('https://') ||
    typeof archiveSha256 !== 'string' ||
    !SHA256.test(archiveSha256) ||
    typeof executableSha256 !== 'string' ||
    !SHA256.test(executableSha256) ||
    typeof teamId !== 'string' ||
    !/^[A-Z0-9]{10}$/.test(teamId)
  )
    throw new Error('cua-driver pin is invalid');
  return { version, url, archiveSha256, executableSha256, teamId };
}

/** Arguments each tool may carry. `session` is the node's to add, so it is not listed. */
const TOOL_ARGUMENTS: Readonly<Record<ComputerUseTool, readonly string[]>> = {
  launch_app: ['bundle_id'],
  list_windows: ['pid'],
  get_window_state: ['pid', 'window_id', 'tree_format', 'include_screenshot'],
  click: ['element_token', 'target', 'delivery_mode', 'button'],
  type_text: ['text', 'element_token', 'target', 'delivery_mode'],
  press_key: ['key', 'element_token', 'target', 'delivery_mode'],
  set_value: ['element_token', 'value', 'pid', 'window_id'],
  scroll: ['element_token', 'direction', 'amount', 'by', 'target', 'delivery_mode'],
  kill_app: ['pid'],
};

/** Tools that send input; each must name one window. */
export const COMPUTER_USE_INPUT_TOOLS: ReadonlySet<ComputerUseTool> = new Set([
  'click',
  'type_text',
  'press_key',
  'set_value',
  'scroll',
]);

function isId(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function namesOneWindow(tool: ComputerUseTool, args: Raw): boolean {
  if (tool === 'set_value') return isId(args.pid) && isId(args.window_id);
  const target = args.target;
  return (
    isObject(target) &&
    target.kind === 'window' &&
    isId(target.pid) &&
    isId(target.window_id) &&
    Object.keys(target).length === 3
  );
}

/** Refuse input meant for a locked screen or a foreground window, whatever the tool. */
export function computerUseDeliveryRefusal(
  options: Record<string, unknown>,
): ComputerUseRefusal | null {
  if ('locked_input' in options)
    return {
      code: 'LOCKED_INPUT_FORBIDDEN',
      message: 'locked_input is never sent: a locked Mac refuses input.',
    };
  if ('delivery_mode' in options && options.delivery_mode !== 'background')
    return { code: 'FOREGROUND_FORBIDDEN', message: 'Only background delivery is allowed.' };
  return null;
}

/**
 * Why a driver call may not be sent, or null. The driver's manifest limits tools and
 * apps but not arguments (0.82.1 accepts `locked_input` in bounded mode), so both the
 * recipe transport and the node check every call here.
 */
export function computerUseCallRefusal(
  tool: string,
  args: Record<string, unknown>,
  allowedTools: readonly ComputerUseTool[] = COMPUTER_USE_TOOLS,
): ComputerUseRefusal | null {
  if (!isComputerUseTool(tool) || !allowedTools.includes(tool))
    return { code: 'TOOL_NOT_ALLOWED', message: `Tool "${tool}" is not allowed.` };
  const delivery = computerUseDeliveryRefusal(args);
  if (delivery) return delivery;
  const unknown = Object.keys(args).filter((key) => !TOOL_ARGUMENTS[tool].includes(key));
  if (unknown.length)
    return {
      code: 'ARGUMENT_NOT_ALLOWED',
      message: `${tool} does not accept ${unknown.join(', ')}.`,
    };
  if (COMPUTER_USE_INPUT_TOOLS.has(tool) && !namesOneWindow(tool, args))
    return { code: 'WINDOW_TARGET_REQUIRED', message: `${tool} must name one window.` };
  return null;
}
