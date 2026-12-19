import path from 'node:path';

/** Watchman writes these to learn when its file events caught up, and leaves them if it dies. */
export const WATCHMAN_COOKIE_PREFIX = '.watchman-cookie-';
export const WATCHMAN_COOKIE_PATTERN = `${WATCHMAN_COOKIE_PREFIX}*`;

/** Whether a `git status --porcelain` entry is an untracked cookie, which is nobody's work. */
export const isWatchmanCookieEntry = (entry: string): boolean =>
  entry.startsWith('?? ') && path.posix.basename(entry.slice(3)).startsWith(WATCHMAN_COOKIE_PREFIX);
