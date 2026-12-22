import type { Terminal } from '@xterm/xterm';

import { interceptOsc52 } from './clipboard-and-attachments.js';
import type { TerminalViewHost } from './types.js';

/** Output held while the terminal attaches. With more than this, tmux has to draw it again. */
const MAX_EARLY_OUTPUT_CHARS = 1024 * 1024;
/** How long an attached terminal may stay blank before its screen is read from tmux. */
const FIRST_PAINT_TIMEOUT_MS = 200;

/**
 * The first screen often arrives before the subscribe reply, or while the size is being settled.
 * It is held until xterm has the size it was drawn for.
 */
export function receivePtyOutput(host: TerminalViewHost, data: string): void {
  if (host._ptyReady || host._mode === 'poll') {
    writePtyOutput(host, data);
    return;
  }
  if (!host._earlyOutput) return;
  host._earlyOutput.push(data);
  const held = host._earlyOutput.reduce((total, chunk) => total + chunk.length, 0);
  if (held > MAX_EARLY_OUTPUT_CHARS) host._earlyOutput = null;
}

export function flushEarlyOutput(host: TerminalViewHost): void {
  const held = host._earlyOutput?.join('');
  host._earlyOutput = [];
  if (held) writePtyOutput(host, held);
}

function writePtyOutput(host: TerminalViewHost, data: string): void {
  host._dataCount++;
  if (host._dataCount <= 3) {
    const preview = data.substring(0, 80).replace(/\x1b/g, 'ESC');
    host._log('data', `#${host._dataCount} len=${data.length} "${preview}"`);
  }
  const sanitized = host._outputFilter.filter(interceptOsc52(host, data));
  if (sanitized) host._terminal?.write(sanitized);
}

export function hasVisibleText(terminal: Terminal): boolean {
  const { active } = terminal.buffer;
  for (let row = 0; row < terminal.rows; row++) {
    if (
      active
        .getLine(active.baseY + row)
        ?.translateToString(true)
        .trim()
    )
      return true;
  }
  return false;
}

/** Resolves once written output shows text, or after the timeout. Call it before writing. */
export function firstPaint(terminal: Terminal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      parsed.dispose();
      resolve();
    };
    const timer = setTimeout(done, FIRST_PAINT_TIMEOUT_MS);
    const parsed = terminal.onWriteParsed(() => {
      if (hasVisibleText(terminal)) done();
    });
  });
}
