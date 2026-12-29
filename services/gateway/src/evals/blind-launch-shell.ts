import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';

/** The blind launch shells' own environment. No credential, no startup file. */
const BLIND_LAUNCH_SHELL_ENVIRONMENT = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'TMUX',
  'TMUX_PANE',
];

/**
 * tmux pane command for a blind launch script. The pane's own shell exits into
 * `env -i` and a startup-file-free bash holding only the names above; the
 * worker's admitted names reach the script's subshell on fd 3, never through a
 * long-lived ancestor's environment or argv. See ./blind-environment.md.
 */
export function blindLaunchShellCommand(script: string, names: readonly string[]): string {
  const keep = BLIND_LAUNCH_SHELL_ENVIRONMENT.map((name) => `\${${name}+"${name}=$${name}"}`);
  // Separate `exec`s: a redirect on the final exec would leak the substitution's fd.
  const stage = [
    'script=$1; shift',
    `exec 3< <(for name in "$@"; do [ -z "\${!name+x}" ] || printf '%s=%s\\0' "$name" "\${!name}"; done)`,
    `exec /usr/bin/env -i ${keep.join(' ')} "$BASH" --noprofile --norc "$script"`,
  ].join('\n');
  return `exec bash --noprofile --norc -c ${shSingleQuote(stage)} farmslot-blind-launch ${script} ${names.join(' ')}`;
}

/**
 * Blind launch script body. The admitted values are read into an unexported
 * array; only the worker subshell exports them before its own `env -i`.
 */
export function blindLaunchScript(command: string, after: readonly string[] = []): string {
  return [
    '__farmslot_env=()',
    `while IFS= read -r -d '' __farmslot_kv; do __farmslot_env+=("$__farmslot_kv"); done <&3`,
    'exec 3<&-',
    '(',
    '[ ${#__farmslot_env[@]} -eq 0 ] || export "${__farmslot_env[@]}"',
    command,
    ')',
    ...after,
  ].join('\n');
}
