import { spawn } from 'node:child_process';

/** Opens the default browser and does not wait for it. */
export function openUrl(url: string): void {
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(opener, [url], { stdio: 'ignore', detached: true }).unref();
}
