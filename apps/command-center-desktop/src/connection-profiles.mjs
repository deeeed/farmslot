import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parsePersonSessionToken } from '@farmslot/protocol';

import { normalizeGatewayUrl, validateConnection } from './connection.mjs';

const MAX_PROFILES = 32;
const MAX_NAME_LENGTH = 80;
/** The id a single connection saved by an older build takes, the same on every load. */
const MIGRATED_PROFILE_ID = 'default';

export function validateProfileName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH)
    throw new Error(`Enter a gateway name of up to ${MAX_NAME_LENGTH} characters.`);
  return name;
}

function defaultName(url) {
  return new URL(url).host.slice(0, MAX_NAME_LENGTH);
}

/** The saved shape of a connection. Passwords, unverified and short-lived credentials are refused. */
function storableConnection(value) {
  const connection = validateConnection(value);
  if (connection.pending) throw new Error('Verify the pending sign-in before saving it.');
  if (connection.password)
    throw new Error(
      'Passwords cannot be saved. Sign in through Command Center to create a device session.',
    );
  if (connection.token && parsePersonSessionToken(connection.token, 'fsa'))
    throw new Error('Access tokens must stay in memory.');
  return connection;
}

function parseProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid saved gateway.');
  const { id, name, ...connection } = value;
  if (typeof id !== 'string' || !id || id.length > 64) throw new Error('Invalid saved gateway.');
  return { id, name: validateProfileName(name), connection: storableConnection(connection) };
}

function parseState(value) {
  // Before named profiles the file held one connection.
  if (value && typeof value === 'object' && !Array.isArray(value) && 'url' in value) {
    const connection = storableConnection(value);
    const profile = { id: MIGRATED_PROFILE_ID, name: defaultName(connection.url), connection };
    return { activeProfileId: profile.id, profiles: [profile] };
  }
  if (!Array.isArray(value?.profiles) || value.profiles.length > MAX_PROFILES)
    throw new Error('Invalid saved gateways.');
  const profiles = value.profiles.map(parseProfile);
  if (
    new Set(profiles.map(({ id }) => id)).size !== profiles.length ||
    new Set(profiles.map(({ connection }) => connection.url)).size !== profiles.length
  )
    throw new Error('Invalid saved gateways.');
  const active = profiles.find(({ id }) => id === value.activeProfileId);
  return { activeProfileId: active?.id ?? null, profiles };
}

/**
 * The profiles in memory and in one encrypted file. A profile with `rememberMe` off lives in
 * memory until the app quits and is never written.
 */
function createProfileFile(directory, encryption) {
  const path = join(directory, 'connection.encrypted');
  let state = { activeProfileId: null, profiles: [] };
  let lastChange = Promise.resolve();

  async function persist(next) {
    const remembered = next.profiles.filter(({ connection }) => connection.rememberMe);
    if (remembered.length === 0) {
      await rm(path, { force: true });
      await rm(`${path}.tmp`, { force: true });
      return;
    }
    if (!encryption.isEncryptionAvailable())
      throw new Error('macOS credential encryption is unavailable.');
    const data = encryption.encryptString(
      JSON.stringify({
        // Null when the active gateway is not remembered: the next launch asks instead of
        // connecting to a different one.
        activeProfileId: remembered.some(({ id }) => id === next.activeProfileId)
          ? next.activeProfileId
          : null,
        profiles: remembered.map(({ id, name, connection }) => ({ id, name, ...connection })),
      }),
    );
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(`${path}.tmp`, data, { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  return {
    current: () => state,
    async read() {
      let data;
      try {
        data = await readFile(path);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
      if (!encryption.isEncryptionAvailable())
        throw new Error('macOS credential encryption is unavailable.');
      state = parseState(JSON.parse(encryption.decryptString(data)));
      return true;
    },
    /** One change at a time, also after a failed one, which leaves the profiles as they were. */
    change(update) {
      const previous = lastChange;
      lastChange = (async () => {
        await Promise.allSettled([previous]);
        const { next, value } = update(state);
        await persist(next);
        state = next;
        return value;
      })();
      return lastChange;
    },
  };
}

function requireProfile(profiles, id) {
  const profile = profiles.find((candidate) => candidate.id === id);
  if (!profile) throw new Error('That gateway is no longer saved.');
  return profile;
}

function append(profiles, name, connection) {
  if (profiles.length >= MAX_PROFILES)
    throw new Error(`Remove a gateway first. You can save up to ${MAX_PROFILES}.`);
  const profile = { id: randomUUID(), name, connection };
  return { profile, profiles: [...profiles, profile] };
}

const replace = (profiles, profile) =>
  profiles.map((candidate) => (candidate.id === profile.id ? profile : candidate));

/** Named gateway profiles, each with the credential of its own gateway. */
export function createConnectionStore(directory, encryption) {
  const file = createProfileFile(directory, encryption);
  return {
    /** The active connection, or null when none is chosen. */
    async load() {
      if (!(await file.read())) return null;
      const { activeProfileId, profiles } = file.current();
      return profiles.find(({ id }) => id === activeProfileId)?.connection ?? null;
    },
    /** Names and addresses only. Credentials never leave through this list. */
    list() {
      const { activeProfileId, profiles } = file.current();
      return {
        activeProfileId,
        profiles: profiles.map(({ id, name, connection }) => ({
          id,
          name,
          url: connection.url,
          rememberMe: connection.rememberMe,
        })),
      };
    },
    /**
     * Saves a verified connection on its gateway's profile and, unless `activate` is false, makes
     * that profile the one the next launch opens.
     */
    save(value, { activate = true } = {}) {
      return file.change(({ activeProfileId, profiles }) => {
        const connection = storableConnection(value);
        const saved = profiles.find((profile) => profile.connection.url === connection.url);
        if (saved)
          return {
            next: {
              activeProfileId: activate ? saved.id : activeProfileId,
              profiles: replace(profiles, { ...saved, connection }),
            },
            value: connection,
          };
        const added = append(profiles, defaultName(connection.url), connection);
        return {
          next: {
            activeProfileId: activate ? added.profile.id : activeProfileId,
            profiles: added.profiles,
          },
          value: connection,
        };
      });
    },
    /** A late credential refresh of a gateway that is no longer active: never reactivates it. */
    updateInactive(value) {
      return file.change(({ activeProfileId, profiles }) => {
        const connection = storableConnection(value);
        const saved = profiles.find((profile) => profile.connection.url === connection.url);
        if (!saved) throw new Error('That gateway is no longer saved.');
        return {
          next: { activeProfileId, profiles: replace(profiles, { ...saved, connection }) },
        };
      });
    },
    /** Adds a gateway without a credential; signing in to it happens after switching. */
    add(value) {
      return file.change(({ activeProfileId, profiles }) => {
        const name = validateProfileName(value?.name);
        const connection = validateConnection({
          url: normalizeGatewayUrl(value.url),
          rememberMe: value.rememberMe,
        });
        const saved = profiles.find((profile) => profile.connection.url === connection.url);
        if (saved) throw new Error(`This gateway is already saved as ${saved.name}.`);
        const added = append(profiles, name, connection);
        return {
          next: { activeProfileId, profiles: added.profiles },
          value: added.profile.id,
        };
      });
    },
    /** The connection of a saved gateway, credential included, without making it active. */
    get: (id) => requireProfile(file.current().profiles, id).connection,
    activate(id) {
      return file.change(({ profiles }) => {
        const { connection } = requireProfile(profiles, id);
        return { next: { activeProfileId: id, profiles }, value: connection };
      });
    },
    rename(id, name) {
      return file.change(({ activeProfileId, profiles }) => {
        const renamed = { ...requireProfile(profiles, id), name: validateProfileName(name) };
        return { next: { activeProfileId, profiles: replace(profiles, renamed) } };
      });
    },
    /** Forgets the gateway and its credential. */
    remove(id) {
      return file.change(({ activeProfileId, profiles }) => {
        requireProfile(profiles, id);
        if (id === activeProfileId)
          throw new Error('Switch to another gateway before removing this one.');
        return {
          next: { activeProfileId, profiles: profiles.filter((profile) => profile.id !== id) },
        };
      });
    },
  };
}
