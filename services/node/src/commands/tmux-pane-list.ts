// The structured `tmux list-panes` row: its format string and the parser that reads it back.
import type { NodeTmuxPane } from '@farmslot/protocol';

// Use a printable sentinel instead of a C0 control character. The launchd-hosted
// node path has observed tmux replacing the previous unit-separator delimiter
// with underscores before stdout reached the parser, which collapsed each pane
// into a malformed session name. A long printable sentinel survives tmux,
// launchd, JSON transport, and shell diagnostics unchanged.
export const PANE_FIELD_SEPARATOR = '<<<FARMSLOT_TMUX_FIELD>>>';
export const PANE_FORMAT = [
  '#{session_name}',
  '#{window_index}',
  '#{window_name}',
  '#{pane_index}',
  '#{pane_id}',
  '#{pane_active}',
  '#{pane_width}',
  '#{pane_height}',
  '#{pane_title}',
  '#{pane_current_path}',
  '#{pane_current_command}',
  '#{pane_pid}',
  '#{pane_dead}',
].join(PANE_FIELD_SEPARATOR);

function parseOptionalInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseTmuxPaneList(stdout: string): NodeTmuxPane[] {
  return stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const fields = line.split(PANE_FIELD_SEPARATOR);
      if (fields.length < 12) {
        throw new Error(
          `tmux list-panes returned malformed row: expected 12 fields, got ${fields.length}`,
        );
      }
      const [
        session,
        window,
        windowName,
        pane,
        paneId,
        active,
        width,
        height,
        title,
        cwd,
        command,
        pid,
        dead,
      ] = fields;
      const target = paneId || `${session}:${window}.${pane}`;
      return {
        session,
        window,
        ...(windowName ? { windowName } : {}),
        pane,
        ...(paneId ? { paneId } : {}),
        target,
        active: active === '1',
        ...(parseOptionalInteger(width) != null ? { width: parseOptionalInteger(width) } : {}),
        ...(parseOptionalInteger(height) != null ? { height: parseOptionalInteger(height) } : {}),
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(command ? { command } : {}),
        ...(parseOptionalInteger(pid) != null ? { pid: parseOptionalInteger(pid) } : {}),
        ...(dead !== undefined ? { dead: dead === '1' } : {}),
      };
    });
}
