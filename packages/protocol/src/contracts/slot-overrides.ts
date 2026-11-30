/**
 * Per-slot `fixture_overrides` and `vars` in `pool/<machine>.json`: the pack sets the
 * default fixture, a slot can name its own source file and template values.
 * Browser-safe string checks shared by the pool loader, the config writers and the UI.
 */

/** Fixture destination (raw `{{runtime_dir}}/x` or expanded `.agent/x`) to its override source. */
export type SlotFixtureOverrides = Record<string, string>;
/** Slot-level `{{name}}` values; they win over project vars and never shadow reserved ones. */
export type SlotTemplateVars = Record<string, string>;

const SLOT_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLACEHOLDER_RE = /\{\{[^{}]*\}\}/u;

/**
 * Placeholders the control plane derives for every slot or run. A slot var with one of
 * these names (in any case) is refused, so a pool edit can never retarget a slot's repo,
 * session, ports or run identity.
 */
export const RESERVED_SLOT_VAR_NAMES: ReadonlySet<string> = new Set([
  'ac_cmd',
  'acceptance_criteria',
  'adb_serial',
  'affected_area',
  'app',
  'artifact_check_cmd',
  'artifact_dir',
  'avd',
  'branch',
  'branch_update_script',
  'cdp_port',
  'comments',
  'default_branch',
  'description',
  'domain',
  'family_id',
  'farmslot_dir',
  'flow',
  'headless',
  'ios_simulator',
  'mark_cmd',
  'metro_port',
  'mode',
  'node_support_dir',
  'platform',
  'port',
  'pr_number',
  'pr_url',
  'primary_repo',
  'publication_base',
  'recipe_dir',
  'recipe_quality_feedback_cmd',
  'repo',
  'run_id',
  'runtime_dir',
  'session',
  'simulator',
  'slot',
  'slot_id',
  'snapshot',
  'task_dir',
  'template',
  'ticket',
  'title',
  'vite_port',
  'watcher_port',
]);

export function isReservedSlotVarName(name: string): boolean {
  return RESERVED_SLOT_VAR_NAMES.has(name.toLowerCase());
}

/** `local` sources live on the gateway host (absolute or `~/`); `pack` ones under the pack's fixtures/. */
export function fixtureOverrideSourceKind(source: string): 'local' | 'pack' {
  return source.startsWith('/') || source.startsWith('~/') ? 'local' : 'pack';
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasParentSegment(value: string): boolean {
  return value.split('/').includes('..');
}

function plainObjectEntries(raw: unknown, field: string): [string, unknown][] | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return `${field} must be an object of string values`;
  }
  return Object.entries(raw);
}

/** Every problem with a slot's `fixture_overrides`; empty when it is valid or absent. */
export function slotFixtureOverridesProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  const entries = plainObjectEntries(raw, 'fixture_overrides');
  if (typeof entries === 'string') return [entries];
  const problems: string[] = [];
  for (const [dst, source] of entries) {
    const label = `fixture_overrides[${JSON.stringify(dst)}]`;
    if (!dst.trim()) problems.push('fixture_overrides keys must be non-empty destinations');
    else if (hasControlCharacter(dst)) problems.push(`${label}: key has a control character`);
    else if (dst.startsWith('/') || dst.startsWith('~') || hasParentSegment(dst))
      problems.push(`${label}: key must be a destination inside the slot checkout`);
    if (typeof source !== 'string' || !source.trim()) {
      problems.push(`${label} must be a non-empty path`);
      continue;
    }
    if (hasControlCharacter(source)) problems.push(`${label}: path has a control character`);
    else if (source.startsWith('~') && !source.startsWith('~/'))
      problems.push(`${label}: only ~/ paths are supported, not ~user`);
    else if (hasParentSegment(source))
      problems.push(`${label}: path must not contain '..' segments`);
  }
  return problems;
}

/** Every problem with a slot's `vars`; empty when it is valid or absent. */
export function slotTemplateVarsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  const entries = plainObjectEntries(raw, 'vars');
  if (typeof entries === 'string') return [entries];
  const problems: string[] = [];
  const seenLower = new Map<string, string>();
  for (const [name, value] of entries) {
    const label = `vars.${name}`;
    if (!SLOT_VAR_NAME_RE.test(name))
      problems.push(
        `vars key ${JSON.stringify(name)} must be a placeholder name ([A-Za-z_][A-Za-z0-9_]*)`,
      );
    else if (isReservedSlotVarName(name))
      problems.push(`${label} is reserved by Farmslot and cannot be set per slot`);
    else {
      const lower = name.toLowerCase();
      const previous = seenLower.get(lower);
      if (previous !== undefined) {
        problems.push(
          `${label} collides with vars.${previous} (both bind {{${name.toUpperCase()}}})`,
        );
      } else {
        seenLower.set(lower, name);
      }
    }
    if (typeof value !== 'string') {
      problems.push(`${label} must be a string`);
      continue;
    }
    if (hasControlCharacter(value)) problems.push(`${label} has a control character`);
    else if (PLACEHOLDER_RE.test(value))
      problems.push(`${label} must not contain {{...}} placeholders`);
  }
  return problems;
}
