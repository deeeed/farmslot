/** Curated dark-mode session tints. Each accent drives the border; the surface mixes it in lightly. */
export const SESSION_TINTS = [
  { id: 'blue', label: 'Blue', accent: '#3b82f6' },
  { id: 'teal', label: 'Teal', accent: '#14b8a6' },
  { id: 'green', label: 'Green', accent: '#22c55e' },
  { id: 'amber', label: 'Amber', accent: '#f59e0b' },
  { id: 'rose', label: 'Rose', accent: '#f43f5e' },
  { id: 'violet', label: 'Violet', accent: '#a855f7' },
  { id: 'slate', label: 'Slate', accent: '#94a3b8' },
] as const;

export type SessionTintId = (typeof SESSION_TINTS)[number]['id'];
export type SessionTints = Readonly<Record<string, SessionTintId>>;

export function isSessionTintId(value: unknown): value is SessionTintId {
  return SESSION_TINTS.some((tint) => tint.id === value);
}

export function sessionTintAccent(id: SessionTintId | undefined): string | undefined {
  return SESSION_TINTS.find((tint) => tint.id === id)?.accent;
}

/** Inline custom properties read by tinted cards and panes; empty when the session has no tint. */
export function sessionTintStyle(id: SessionTintId | undefined): string {
  const accent = sessionTintAccent(id);
  return accent ? `--session-accent:${accent};` : '';
}

export function parseSessionTints(raw: string | null): Record<string, SessionTintId> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, SessionTintId> = {};
  for (const [key, value] of Object.entries(parsed)) {
    // Older tmux tints ended with the pane ID. A session now owns one tint across windows.
    const sessionKey = key.startsWith('tmux:') ? key.replace(/:%\d+$/, '') : key;
    if (sessionKey && isSessionTintId(value)) out[sessionKey] = value;
  }
  return out;
}

/** `null` resets the session to the default surface. */
export function withSessionTint(
  tints: SessionTints,
  key: string,
  tint: SessionTintId | null,
): Record<string, SessionTintId> {
  const next = { ...tints };
  if (tint) next[key] = tint;
  else delete next[key];
  return next;
}
