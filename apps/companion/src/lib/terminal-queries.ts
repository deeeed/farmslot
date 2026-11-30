/**
 * Companion's terminals show a tmux client attached through the gateway, a relay that can take
 * several seconds. The tmux client queries its terminal when it attaches and stops waiting after a
 * few seconds; a reply that arrives later is typed into the pane as keys (zsh then shows
 * "0;276;0c"). tmux works without the replies (it falls back to TERM), so the terminal view leaves
 * every query unanswered.
 *
 * Likewise, terminal input in Companion is delivered directly into the target pane via
 * `terminal.workerInput` (tmux paste-buffer / send-keys), not to the attached tmux client's stdin.
 * If tmux enables client mouse tracking (?1000/?1002/?1003/?1005/?1006/?1015/?1016) or focus
 * reporting (?1004), xterm emits raw escape sequences (`^[[O`, `^[[I`, `^[[<0;...M`) that panes
 * without SGR mouse parsing (such as Antigravity `agy` or plain shells) print verbatim into the
 * prompt. We block those client-tracking DECSET modes and strip any mouse/focus report emitted by
 * xterm before forwarding input.
 *
 * Plain JavaScript source: it runs inside the terminal WebView, and the tests run it against xterm.
 */
export const SILENCE_TERMINAL_QUERIES_JS = `
function silenceTerminalQueries(term) {
  var handled = function () { return true; };
  var blockedClientModes = {
    1000: 1,
    1002: 1,
    1003: 1,
    1004: 1,
    1005: 1,
    1006: 1,
    1015: 1,
    1016: 1
  };
  [
    { final: 'c' },
    { prefix: '>', final: 'c' },
    { final: 'n' },
    { prefix: '?', final: 'n' },
    { intermediates: '$', final: 'p' },
    { prefix: '?', intermediates: '$', final: 'p' }
  ].forEach(function (id) { term.parser.registerCsiHandler(id, handled); });
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, function (params) {
    if (!params || !params.length) return false;
    for (var i = 0; i < params.length; i++) {
      var code = Array.isArray(params[i]) ? params[i][0] : params[i];
      if (!blockedClientModes[code]) return false;
    }
    return true;
  });
  term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, handled);
  [4, 10, 11, 12].forEach(function (code) {
    term.parser.registerOscHandler(code, function (data) { return data.indexOf('?') !== -1; });
  });
}
`;

// Strips xterm client mouse (SGR, URXVT, X10) and focus-in/focus-out reports so pane-directed
// input never injects raw escape sequences into shells or runners like Antigravity (agy).
// Bracketed clipboard pastes (\x1b[200~...\x1b[201~) are preserved verbatim.
const CLIENT_TERMINAL_REPORT_PATTERN =
  '\\x1b\\[(?:<\\d+;\\d+;\\d+[Mm]|\\d+;\\d+;\\d+M|M[\\x20-\\xff]{3}|[IO])';

export const STRIP_CLIENT_TERMINAL_REPORTS_JS = `
function stripClientTerminalReports(data) {
  if (typeof data !== 'string' || data.indexOf('\\x1b[') === -1) return data;
  if (data.indexOf('\\x1b[200~') !== -1) return data;
  return data.replace(/${CLIENT_TERMINAL_REPORT_PATTERN}/g, '');
}
`;

const CLIENT_TERMINAL_REPORT_RE = new RegExp(CLIENT_TERMINAL_REPORT_PATTERN, 'g');

export function stripClientTerminalReports(data: string): string {
  if (!data || !data.includes('\x1b[')) return data;
  if (data.includes('\x1b[200~')) return data;
  return data.replace(CLIENT_TERMINAL_REPORT_RE, '');
}
