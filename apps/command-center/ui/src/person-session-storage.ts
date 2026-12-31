import {
  parsePersonSessionAuth,
  type PersonSessionAuth,
  PersonSessionChangedError,
  type PersonSessionStorage,
  samePersonSessionAuthority,
} from '@farmslot/protocol';

import {
  getDesktopConnection,
  isDesktopClient,
  saveDesktopCredentials,
} from './desktop-connection.js';

/**
 * Marks a Desktop session as bound to this device's key. Desktop 0.2.5 stores sessions with its own
 * older parser, which drops `keyBound`; without it the token would be offered again. One marker per
 * session, because the saved gateways share this storage.
 */
function desktopBoundKey(sessionId: string): string {
  return `farmslot.desktop.key-bound-session:${sessionId}`;
}

function personSessionStorageKey(urls: string[]): string {
  return `farmslot.gateway.person-session:${JSON.stringify([...new Set(urls)].sort())}`;
}

/**
 * Older Command Center builds stored one device session under the full candidate-URL list without
 * recording which endpoint issued it. Retire that legacy multi-URL entry so no orphaned refresh
 * token remains in browser storage, and tell the caller whether an active session was cleared.
 */
export function retireLegacyMultiUrlPersonSession(
  urls: string[],
): 'cleared-session' | 'cleared-marker' | 'none' {
  if (isDesktopClient()) return 'none';
  const unique = [...new Set(urls)].sort();
  if (unique.length <= 1) return 'none';
  const legacyKey = personSessionStorageKey(unique);
  const raw = localStorage.getItem(legacyKey);
  if (raw === null) return 'none';
  localStorage.removeItem(legacyKey);
  return raw === 'null' ? 'cleared-marker' : 'cleared-session';
}

/** Drops this browser's device session with a gateway that was removed from the saved list. */
export function forgetPersonSession(
  urls: string[],
  set: (key: string, value: string | null) => void,
): void {
  for (const candidate of [urls, ...urls.map((url) => [url])])
    set(personSessionStorageKey(candidate), null);
}

/** One record per explicitly selected gateway set, including an ended-login marker. */
export class CommandCenterPersonSessionStorage implements PersonSessionStorage {
  private readonly key: string;
  private readonly desktop = isDesktopClient();
  private readonly desktopUrl = getDesktopConnection()?.url;
  private expected: string | null;
  private validating = false;
  private pending: PersonSessionAuth | null | undefined;

  constructor(urls: string[]) {
    this.key = personSessionStorageKey(urls);
    this.expected = this.read();
  }

  get required(): boolean {
    return this.expected !== null;
  }

  async load(): Promise<PersonSessionAuth | null> {
    if (this.pending !== undefined) return this.pending;
    return this.synchronize();
  }

  private parse(raw: string | null): PersonSessionAuth | null {
    if (raw === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error('The saved device sign-in is invalid. Sign in again.');
    }
    if (value === null) return null;
    const auth = parsePersonSessionAuth(value);
    if (!auth) throw new Error('The saved device sign-in is invalid. Sign in again.');
    if (this.desktop && localStorage.getItem(desktopBoundKey(auth.session.id)))
      auth.session.keyBound = true;
    return auth;
  }

  private synchronize(): PersonSessionAuth | null {
    const raw = this.read();
    const current = this.parse(raw);
    if (raw !== this.expected) {
      const expected = this.parse(this.expected);
      if (!expected || !current || !samePersonSessionAuthority(expected, current))
        throw new PersonSessionChangedError();
      this.expected = raw;
    }
    return current;
  }

  beginValidation(): void {
    this.validating = true;
  }

  async save(value: PersonSessionAuth | null): Promise<void> {
    if (value === null) {
      // Confirmed session end/expiry must always persist immediately so a later sign-in
      // never restores a stale expired session from storage.
      this.pending = undefined;
      this.validating = false;
      await this.persist(null);
      return;
    }
    const parsed = parsePersonSessionAuth(value);
    if (!parsed) throw new Error('Invalid device sign-in storage value.');
    if (this.validating) {
      this.pending = parsed;
      return;
    }
    await this.persist(parsed);
  }

  async commit(): Promise<void> {
    if (this.pending !== undefined) await this.persist(this.pending);
    this.pending = undefined;
    this.validating = false;
  }

  discardPending(): void {
    this.pending = undefined;
    this.validating = false;
  }

  hasPending(): boolean {
    return this.pending !== undefined;
  }

  private read(): string | null {
    if (!this.desktop) return localStorage.getItem(this.key);
    const connection = getDesktopConnection();
    if (connection?.url !== this.desktopUrl) throw new PersonSessionChangedError();
    return connection?.personSession === undefined
      ? null
      : JSON.stringify(connection.personSession);
  }

  private async persist(value: PersonSessionAuth | null): Promise<void> {
    const current = this.synchronize();
    const latest =
      value &&
      current &&
      samePersonSessionAuthority(value, current) &&
      Date.parse(current.session.lastRefreshedAt) > Date.parse(value.session.lastRefreshedAt)
        ? current
        : value;
    const serialized = JSON.stringify(latest);
    if (this.desktop) {
      if (latest?.session.keyBound)
        localStorage.setItem(desktopBoundKey(latest.session.id), 'true');
      await saveDesktopCredentials({ personSession: latest });
      if (current && current.session.id !== latest?.session.id)
        localStorage.removeItem(desktopBoundKey(current.session.id));
    } else localStorage.setItem(this.key, serialized);
    this.expected = serialized;
  }
}

/** Keep a previously signed-in implicit endpoint when a new dev default is introduced. */
export function retainedImplicitPersonGatewayUrls(
  current: string[],
  previous: string[],
  hasSelectedCredentials = false,
): string[] {
  if (hasSelectedCredentials) return current;
  if (new CommandCenterPersonSessionStorage(current).required) return current;
  return new CommandCenterPersonSessionStorage(previous).required ? previous : current;
}
