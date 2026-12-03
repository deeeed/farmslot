import AsyncStorage from '@react-native-async-storage/async-storage';
import { addNetworkStateListener } from 'expo-network';
import { AppState } from 'react-native';
import { create } from 'zustand';

import {
  Events,
  type GatewayAuthConnectResult,
  type GatewayVoiceSttCapability,
  type MonitorViolationPayload,
  type PersonDeviceSession,
  type PersonSessionAuth,
  type Run,
  signOutAccount,
} from '@farmslot/protocol';

import {
  type ConnectionHealthState,
  type ConnectionLiveness,
  INITIAL_CONNECTION_LIVENESS,
  livenessAfterFailure,
  livenessAfterSuccess,
  livenessForTransportState,
} from '../lib/connection-liveness';
import { type ConnectionProbeResult, runConnectionProbe } from '../lib/connection-probe';
import { isCurrentConnectionProbe } from '../lib/connection-probe-identity';
import {
  ConnectionProbeAttemptTracker,
  connectionProbeInvalidation,
} from '../lib/connection-store-probe';
import {
  type ConnectionState,
  type GatewayAuthCredentials,
  GatewayClient,
  type GatewayHttpAuthHeaders,
  gatewayHttpAuthHeaders,
  signOutGatewayDevice,
  testGatewayConnection,
} from '../lib/gateway-client';
import {
  gatewayProfileForConnection,
  selectInitialGatewayConnection,
} from '../lib/gateway-profile-selection';
import {
  parseGatewayProfilesFromStorage,
  sanitizeGatewayProfilesForStorage,
} from '../lib/gateway-profile-storage';
import { commandCenterUrlForProfile } from '../lib/gateway-profile-web-url';
import {
  DEFAULT_GATEWAY_PROFILES,
  DEFAULT_GATEWAY_URL,
  endGatewayProfilePersonLogin,
  forgetGatewayProfileSecret,
  type GatewayProfile,
  type GatewayProfileAuthMode,
  type GatewayProfileLoginOptions,
  isLegacyPresetGatewayUrl,
  mergeGatewayProfiles,
  prepareGatewayProfileLogin,
  profileIdForUrl,
  profileSecretStorageKey,
  readGatewayProfilePersonSession,
  readGatewayProfileServiceSaveId,
  restoreGatewayProfileLogin,
} from '../lib/gateway-profiles';
import { notifyRunCompleted, notifyViolation } from '../lib/notifications';
import {
  type StartupWorkspace,
  startupWorkspaceAfterConnectionChange,
} from '../lib/startup-run-destination';
import type { WorkspaceAccess } from '../lib/workspace-access';

import { resetFarmState } from './reset-farm-state';

const SIGNED_OUT_KEY = '@farmslot:signedOut';
const GATEWAY_URL_KEY = '@farmslot:gatewayUrl';
const GATEWAY_PROFILES_KEY = '@farmslot:gatewayProfiles';
export const PENDING_PROFILE_SAVES_KEY = '@farmslot:pendingProfileSaves';
let profileStorageMutationQueue: Promise<void> = Promise.resolve();

interface PendingProfileSaveEntry {
  profile: GatewayProfile;
  loginKind: 'person' | 'token';
  sessionId: string | null;
  saveId: string | null;
  previousSessionId: string | null;
}

function generateProfileSaveId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Serializes profile-list reads, updates, AsyncStorage writes, and readbacks so overlapping
 * pairing and manual profile saves never read the same stale list and overwrite each other.
 */
function serializeProfileStorageMutation<T>(work: () => Promise<T>): Promise<T> {
  const next = profileStorageMutationQueue.then(work, work);
  profileStorageMutationQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function readPendingProfileSavesUnlocked(): Promise<Record<string, PendingProfileSaveEntry>> {
  const raw = await AsyncStorage.getItem(PENDING_PROFILE_SAVES_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, PendingProfileSaveEntry> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as {
        profile?: unknown;
        loginKind?: unknown;
        sessionId?: unknown;
        saveId?: unknown;
        previousSessionId?: unknown;
      };
      const sanitized = parseGatewayProfilesFromStorage(
        JSON.stringify(entry.profile ? [entry.profile] : []),
      )[0];
      if (!sanitized || sanitized.id !== id) continue;
      const sessionId =
        typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : null;
      const saveId = typeof entry.saveId === 'string' && entry.saveId ? entry.saveId : null;
      const previousSessionId =
        typeof entry.previousSessionId === 'string' && entry.previousSessionId
          ? entry.previousSessionId
          : null;
      const loginKind =
        entry.loginKind === 'token' || entry.loginKind === 'person'
          ? entry.loginKind
          : sessionId
            ? 'person'
            : 'token';
      result[id] = { profile: sanitized, loginKind, sessionId, saveId, previousSessionId };
    }
    return result;
  } catch {
    return {};
  }
}

async function writePendingProfileSavesUnlocked(
  entries: Record<string, PendingProfileSaveEntry>,
): Promise<void> {
  if (Object.keys(entries).length === 0) {
    await AsyncStorage.removeItem(PENDING_PROFILE_SAVES_KEY);
    return;
  }
  await AsyncStorage.setItem(PENDING_PROFILE_SAVES_KEY, JSON.stringify(entries));
}

async function recordPendingProfileSave(
  profile: GatewayProfile,
  loginKind: 'person' | 'token',
  sessionId: string | null,
  saveId: string,
  previousSessionId: string | null,
): Promise<void> {
  const sanitized = sanitizeGatewayProfilesForStorage([profile])[0];
  if (!sanitized) return;
  await serializeProfileStorageMutation(async () => {
    const entries = await readPendingProfileSavesUnlocked();
    entries[sanitized.id] = {
      profile: sanitized,
      loginKind,
      sessionId,
      saveId,
      previousSessionId,
    };
    await writePendingProfileSavesUnlocked(entries);
  });
}

async function clearPendingProfileSaveUnlocked(profileId: string): Promise<void> {
  const entries = await readPendingProfileSavesUnlocked();
  if (!(profileId in entries)) return;
  delete entries[profileId];
  await writePendingProfileSavesUnlocked(entries);
}

async function clearPendingProfileSave(profileId: string): Promise<void> {
  await serializeProfileStorageMutation(() => clearPendingProfileSaveUnlocked(profileId));
}

/**
 * Reconciles any interrupted credential-backed profile save recorded before writing to SecureStore:
 * - For person-session saves, verifies SecureStore holds the exact journaled `sessionId`.
 * - For token saves, verifies SecureStore holds either the exact journaled `saveId` (service token)
 *   or a newly minted person session distinct from `previousSessionId` (exchanged person token),
 *   preventing a stale legacy or pre-existing SecureStore token from falsely replaying a crashed save.
 * - Commits verified metadata updates (for both new and existing profiles) to AsyncStorage, then
 *   clears the pending journal.
 */
export async function recoverPendingProfileSaves(): Promise<GatewayProfile[]> {
  return serializeProfileStorageMutation(async () => {
    const storedProfiles = await readSavedProfiles();
    const pending = await readPendingProfileSavesUnlocked();
    const pendingIds = Object.keys(pending);
    if (pendingIds.length === 0) return storedProfiles;
    const nextProfiles = [...storedProfiles];
    let changed = false;
    for (const profileId of pendingIds) {
      const entry = pending[profileId];
      const storedSession = await readGatewayProfilePersonSession(entry.profile);
      let hasVerifiedCredential = false;
      if (entry.loginKind === 'person') {
        hasVerifiedCredential = Boolean(
          storedSession &&
          (entry.sessionId !== null
            ? storedSession.session.id === entry.sessionId
            : storedSession.session.id !== entry.previousSessionId),
        );
      } else {
        const matchedNewPersonSession = Boolean(
          storedSession && storedSession.session.id !== entry.previousSessionId,
        );
        const matchedServiceSaveId =
          !matchedNewPersonSession &&
          entry.saveId !== null &&
          (await readGatewayProfileServiceSaveId(entry.profile)) === entry.saveId;
        hasVerifiedCredential = matchedNewPersonSession || matchedServiceSaveId;
      }
      if (!hasVerifiedCredential) continue;
      const existingIndex = nextProfiles.findIndex((candidate) => candidate.id === profileId);
      if (existingIndex >= 0) {
        const current = nextProfiles[existingIndex];
        const merged = { ...current, ...entry.profile };
        if (JSON.stringify(current) !== JSON.stringify(merged)) {
          nextProfiles[existingIndex] = merged;
          changed = true;
        }
      } else {
        nextProfiles.push(entry.profile);
        changed = true;
      }
    }
    const finalProfiles = changed ? mergeGatewayProfiles(nextProfiles) : storedProfiles;
    if (changed) {
      await AsyncStorage.setItem(
        GATEWAY_PROFILES_KEY,
        JSON.stringify(sanitizeGatewayProfilesForStorage(finalProfiles)),
      );
    }
    await AsyncStorage.removeItem(PENDING_PROFILE_SAVES_KEY);
    return finalProfiles;
  });
}
const ACTIVE_GATEWAY_PROFILE_KEY = '@farmslot:activeGatewayProfileId';
const LIVENESS_PROBE_TIMEOUT_MS = 8_000;
// Deleting a signed-in profile waits this long for its gateway before ending the login locally.
const PROFILE_SIGN_OUT_TIMEOUTS = { connectMs: 5_000, pingMs: 5_000 };

let networkSubscription: ReturnType<typeof addNetworkStateListener> | null = null;
const probeAttemptTracker = new ConnectionProbeAttemptTracker();

export type { ConnectionProbeResult } from '../lib/connection-probe';

/** `deviceStillListed`: the gateway did not confirm the sign-out, so it may still list this device. */
export interface ProfileDeleteResult {
  deviceStillListed: boolean;
}

interface ConnectionStore {
  status: ConnectionState;
  signedOut: boolean;
  personSession: PersonDeviceSession | null;
  signOut: () => Promise<void>;
  principalId: string | null;
  workspaceAccess: WorkspaceAccess;
  authorityEpoch: number;
  healthStatus: ConnectionHealthState;
  gatewayUrl: string;
  profiles: GatewayProfile[];
  activeProfileId: string;
  activeProfileAuthMode: GatewayProfileAuthMode;
  activeProfileHttpAuthHeaders: GatewayHttpAuthHeaders;
  gatewayVoiceStt: GatewayVoiceSttCapability | null;
  client: GatewayClient | null;
  lastConnectedAt: number | null;
  lastSuccessfulProbeAt: number | null;
  lastProbeLatencyMs: number | null;
  lastProbeError: string | null;
  gatewayCompatibilityHint: string | null;
  consecutiveProbeFailures: number;
  probeInProgress: boolean;
  lastSyncError: string | null;
  initializing: boolean;
  startupWorkspace?: StartupWorkspace | null;
  init: () => Promise<void>;
  setGatewayUrl: (url: string) => Promise<void>;
  setActiveProfile: (profileId: string) => Promise<void>;
  saveProfile: (
    profile: GatewayProfile,
    secret?: string,
    personSession?: PersonSessionAuth,
    verification?: GatewayAuthConnectResult,
    options?: GatewayProfileLoginOptions & { onCommitted?: () => void },
  ) => Promise<void>;
  setProfileAuth: (
    profileId: string,
    authMode: GatewayProfileAuthMode,
    secret: string,
    personSession?: PersonSessionAuth,
    verification?: GatewayAuthConnectResult,
    options?: GatewayProfileLoginOptions & { onCommitted?: () => void },
  ) => Promise<void>;
  /** A profile with a person login signs this device out of its gateway as part of the delete. */
  deleteProfile: (profileId: string) => Promise<ProfileDeleteResult>;
  resetSavedProfiles: () => Promise<void>;
  connect: () => void;
  retryConnection: () => Promise<ConnectionProbeResult>;
  disconnect: () => void;
  probeConnection: () => Promise<ConnectionProbeResult>;
  testConnection: () => Promise<ConnectionProbeResult>;
}

export const useConnectionStore = create<ConnectionStore>((set, get) => ({
  status: 'disconnected',
  signedOut: false,
  personSession: null,
  principalId: null,
  workspaceAccess: 'none',
  authorityEpoch: 0,
  healthStatus: INITIAL_CONNECTION_LIVENESS.status,
  gatewayUrl: DEFAULT_GATEWAY_URL,
  profiles: DEFAULT_GATEWAY_PROFILES,
  activeProfileId: DEFAULT_GATEWAY_PROFILES[0]?.id ?? '',
  activeProfileAuthMode: DEFAULT_GATEWAY_PROFILES[0]?.authMode ?? 'none',
  activeProfileHttpAuthHeaders: {},
  gatewayVoiceStt: null,
  client: null,
  lastConnectedAt: null,
  lastSuccessfulProbeAt: null,
  lastProbeLatencyMs: null,
  lastProbeError: null,
  gatewayCompatibilityHint: null,
  consecutiveProbeFailures: 0,
  probeInProgress: false,
  lastSyncError: null,
  initializing: false,

  init: async () => {
    if (get().client || get().initializing) return; // Prevent concurrent init and HMR duplication
    set({ initializing: true });
    try {
      const signedOut = (await AsyncStorage.getItem(SIGNED_OUT_KEY)) === 'true';
      const saved = await AsyncStorage.getItem(GATEWAY_URL_KEY);
      const savedProfiles = await recoverPendingProfileSaves();
      const profiles = mergeGatewayProfiles(savedProfiles);
      const savedActiveProfileId = await AsyncStorage.getItem(ACTIVE_GATEWAY_PROFILE_KEY);
      const savedUrl = saved && !isLegacyPresetGatewayUrl(saved) ? saved : null;
      const { profile: activeProfile, url } = selectInitialGatewayConnection(
        profiles,
        savedUrl,
        savedActiveProfileId,
        DEFAULT_GATEWAY_URL,
      );
      const auth =
        !signedOut && activeProfile ? await authCredentialsForProfile(activeProfile) : {};
      const client = new GatewayClient(url, auth);
      const session =
        !signedOut && activeProfile ? await readGatewayProfilePersonSession(activeProfile) : null;

      // Completion alerts do not own the run collection.
      client.subscribe(Events.RUN_COMPLETED, (payload) => {
        if (get().client !== client || client.workspaceAccess !== 'farm') return;
        const data = payload as { run?: Run };
        if (data.run)
          void notifyRunCompleted(data.run).catch((error: unknown) => {
            set({
              lastSyncError: `Run notification failed: ${error instanceof Error ? error.message : String(error)}`,
            });
          });
      });

      client.subscribe(Events.MONITOR_VIOLATION, (payload) => {
        notifyViolation(payload as MonitorViolationPayload);
      });

      client.onConnectionChange((status) => {
        if (get().client !== client) return;
        const principalId = client.authenticatedPrincipal?.id ?? null;
        const workspaceAccess = client.workspaceAccess;
        const authorityChanged =
          get().principalId !== principalId || get().workspaceAccess !== workspaceAccess;
        if (authorityChanged) {
          if (get().workspaceAccess !== 'none' || workspaceAccess !== 'farm') resetFarmState();
          probeAttemptTracker.invalidate();
        }
        const liveness = livenessForTransportState(
          authorityChanged ? INITIAL_CONNECTION_LIVENESS : livenessFromStore(get()),
          status,
        );
        set({
          status,
          principalId,
          workspaceAccess,
          startupWorkspace: startupWorkspaceAfterConnectionChange(
            get().startupWorkspace,
            client.resourceConnectionReason,
            status === 'connected' ? { principalId, workspaceAccess } : undefined,
          ),
          activeProfileHttpAuthHeaders: client.httpAuthHeaders,
          gatewayVoiceStt:
            status === 'connected'
              ? (client.authenticatedConnection?.capabilities?.voiceStt ?? null)
              : null,
          personSession: client.personDeviceSession,
          authorityEpoch: get().authorityEpoch + (authorityChanged ? 1 : 0),
          ...(authorityChanged
            ? { lastSyncError: null, gatewayCompatibilityHint: null, probeInProgress: false }
            : {}),
          ...livenessPatch(liveness),
          lastConnectedAt: status === 'connected' ? Date.now() : get().lastConnectedAt,
        });
        if (status === 'connected') {
          void get().probeConnection();
        }
      });

      set({
        signedOut,
        personSession: session?.session ?? null,
        startupWorkspace: {
          profileId: activeProfile?.id ?? '',
          gatewayUrl: url,
          principalId: session?.session.principalId ?? null,
        },
        gatewayUrl: url,
        profiles,
        activeProfileId: activeProfile?.id ?? '',
        activeProfileAuthMode: activeProfile?.authMode ?? 'none',
        activeProfileHttpAuthHeaders: gatewayHttpAuthHeaders(auth),
        client,
      });

      client.onHeartbeat((latencyMs, completedAt) => {
        if (get().client === client)
          set(
            livenessPatch(livenessAfterSuccess(livenessFromStore(get()), completedAt, latencyMs)),
          );
      });
      networkSubscription?.remove();
      networkSubscription = addNetworkStateListener(() => {
        if (!get().signedOut) get().client?.wake();
      });
      if (!signedOut) client.connect();
    } finally {
      set({ initializing: false });
    }
  },

  setGatewayUrl: async (url: string) => {
    if (url) await AsyncStorage.setItem(GATEWAY_URL_KEY, url);
    else await AsyncStorage.removeItem(GATEWAY_URL_KEY);
    const { profiles } = get();
    const matchingProfileId = profileIdForUrl(profiles, url);
    if (matchingProfileId)
      await AsyncStorage.setItem(ACTIVE_GATEWAY_PROFILE_KEY, matchingProfileId);
    else await AsyncStorage.removeItem(ACTIVE_GATEWAY_PROFILE_KEY);
    const profile = matchingProfileId
      ? profiles.find((candidate) => candidate.id === matchingProfileId)
      : undefined;
    const auth = profile ? await authCredentialsForProfile(profile) : {};
    const nextAuthMode = matchingProfileId ? (profile?.authMode ?? 'none') : 'none';
    const nextAuthHeaders = matchingProfileId ? gatewayHttpAuthHeaders(auth) : {};
    const state = get();
    const transition = connectionIdentityTransition(state, {
      url,
      profileId: matchingProfileId ?? '',
      authMode: nextAuthMode,
      authHeaders: nextAuthHeaders,
    });
    set({
      gatewayUrl: url,
      activeProfileId: matchingProfileId ?? '',
      activeProfileAuthMode: nextAuthMode,
      activeProfileHttpAuthHeaders: nextAuthHeaders,
      ...transition.patch,
    });
    if (transition.changed) {
      resetFarmState();
      probeAttemptTracker.invalidate();
    }

    await state.client?.setConnection(
      url,
      auth,
      transition.changed,
      state.activeProfileId !== (matchingProfileId ?? '') ? 'profile-change' : 'principal-change',
    );
  },

  setActiveProfile: async (profileId: string) => {
    const profile = get().profiles.find((candidate) => candidate.id === profileId);
    if (!profile) return;
    // A login that cannot be read must not become the saved selection a restart opens.
    const auth = await authCredentialsForProfile(profile);
    await AsyncStorage.multiSet([
      [ACTIVE_GATEWAY_PROFILE_KEY, profile.id],
      [GATEWAY_URL_KEY, profile.url],
    ]);
    await AsyncStorage.removeItem(SIGNED_OUT_KEY);
    set({ signedOut: false });
    const authMode = profile.authMode ?? 'none';
    const authHeaders = gatewayHttpAuthHeaders(auth);
    const state = get();
    const transition = connectionIdentityTransition(state, {
      url: profile.url,
      profileId: profile.id,
      authMode,
      authHeaders,
    });
    set({
      activeProfileId: profile.id,
      activeProfileAuthMode: authMode,
      activeProfileHttpAuthHeaders: authHeaders,
      gatewayUrl: profile.url,
      ...transition.patch,
    });
    if (transition.changed) {
      resetFarmState();
      probeAttemptTracker.invalidate();
    }

    await state.client?.setConnection(
      profile.url,
      auth,
      transition.changed,
      state.activeProfileId !== profile.id ? 'profile-change' : 'principal-change',
    );
  },

  saveProfile: async (
    profile: GatewayProfile,
    secret?: string,
    personSession?: PersonSessionAuth,
    verification?: GatewayAuthConnectResult,
    options: GatewayProfileLoginOptions & { onCommitted?: () => void } = {},
  ) => {
    const normalizedProfile: GatewayProfile = {
      ...profile,
      commandCenterUrl: commandCenterUrlForProfile(
        profile,
        get().profiles.find((p) => p.id === profile.id),
      ),
      authMode: profile.authMode ?? 'none',
      secretStorageKey:
        profile.authMode && profile.authMode !== 'none'
          ? (profile.secretStorageKey ?? profileSecretStorageKey(profile.id))
          : undefined,
    };
    const shouldJournalPendingSave = Boolean(
      personSession || (secret?.trim() && normalizedProfile.authMode !== 'none'),
    );
    const saveId = shouldJournalPendingSave ? generateProfileSaveId() : undefined;
    let replaced: { value: string | null } | undefined;
    const login = await prepareGatewayProfileLogin(normalizedProfile, secret, personSession, {
      ...options,
      ...(saveId ? { saveId } : {}),
      onReplace: (previous) => {
        if (!replaced) replaced = { value: previous };
        options.onReplace?.(previous);
      },
    });
    if (shouldJournalPendingSave && saveId) {
      const previousSessionId =
        (await readGatewayProfilePersonSession(normalizedProfile))?.session.id ?? null;
      // Journal non-secret profile metadata + opaque saveId BEFORE writing any credential to
      // SecureStore so startup recovery only replays a credential written by this exact save.
      await recordPendingProfileSave(
        normalizedProfile,
        personSession ? 'person' : 'token',
        personSession?.session.id ?? null,
        saveId,
        previousSessionId,
      );
    }
    let committed = false;
    let effectivePersonSession: PersonSessionAuth | undefined = personSession;
    try {
      if (personSession) {
        const current = await readGatewayProfilePersonSession(normalizedProfile);
        if (
          current &&
          current.session.id !== personSession.session.id &&
          !options.replacePersonLogin
        )
          throw new Error('Sign out this device before replacing its person login.');
        await login.credentials.sessionStorage.save(personSession);
        const result =
          verification ?? (await testGatewayConnection(normalizedProfile.url, login.credentials));
        await login.commitVerifiedCredential(result);
      } else if (secret?.trim() && normalizedProfile.authMode !== 'none') {
        const result =
          verification ?? (await testGatewayConnection(normalizedProfile.url, login.credentials));
        await login.commitVerifiedCredential(result);
      }
      effectivePersonSession = personSession ?? login.committedPersonSession();
      await serializeProfileStorageMutation(async () => {
        const profiles = mergeGatewayProfiles([
          ...get().profiles.filter((candidate) => candidate.id !== normalizedProfile.id),
          normalizedProfile,
        ]);
        await AsyncStorage.setItem(
          GATEWAY_PROFILES_KEY,
          JSON.stringify(sanitizeGatewayProfilesForStorage(profiles)),
        );
        // Because all profile-list mutations are serialized through profileStorageMutationQueue,
        // AsyncStorage.setItem is the durable commit point and no concurrent save can clobber it.
        committed = true;
        options.onCommitted?.();
        set({ profiles });
        const persistedProfiles = mergeGatewayProfiles(await readSavedProfiles());
        if (!persistedProfiles.some((candidate) => candidate.id === normalizedProfile.id)) {
          throw new Error(
            `Gateway profile ${normalizedProfile.name} was not persisted. Check the profile URL and retry pairing.`,
          );
        }
        if (shouldJournalPendingSave) {
          try {
            await clearPendingProfileSaveUnlocked(normalizedProfile.id);
          } catch {
            // The profile is already durably committed; init() will clear any stale journal entry.
          }
        }
      });
    } catch (error) {
      if (!committed) {
        const failures: unknown[] = [error];
        if (replaced) {
          try {
            await restoreGatewayProfileLogin(normalizedProfile, replaced.value, {
              personSessionId: effectivePersonSession?.session.id,
              credential: secret,
            });
          } catch (restoreError) {
            failures.push(restoreError);
          }
        }
        // When saveProfile minted a person session from a raw person token during
        // testGatewayConnection, the caller has no discard() handle for it, so revoke it here.
        if (!personSession && effectivePersonSession) {
          let held: PersonSessionAuth | null = effectivePersonSession;
          try {
            await signOutGatewayDevice(normalizedProfile.url, {
              sessionStorage: {
                load: async () => held,
                save: async (value) => {
                  held = value;
                },
              },
              personSessionRequired: true,
            });
          } catch (revokeError) {
            failures.push(revokeError);
          }
        }
        if (shouldJournalPendingSave && failures.length === 1) {
          try {
            await clearPendingProfileSave(normalizedProfile.id);
          } catch {
            // Startup recovery ignores journal entries whose SecureStore session was rolled back.
          }
        }
        if (failures.length > 1) {
          const reason = error instanceof Error ? error.message : String(error);
          const details = failures
            .slice(1)
            .map((cause) => (cause instanceof Error ? cause.message : String(cause)))
            .join(' ');
          throw new AggregateError(
            failures,
            `${reason} Failed sign-in cleanup could not complete: ${details}`,
          );
        }
      }
      throw error;
    }
  },

  setProfileAuth: async (
    profileId: string,
    authMode: GatewayProfileAuthMode,
    secret: string,
    personSession?: PersonSessionAuth,
    verification?: GatewayAuthConnectResult,
    options?: GatewayProfileLoginOptions & { onCommitted?: () => void },
  ) => {
    const profile = get().profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      throw new Error(
        'The gateway profile was removed while signing in. Add the profile again before signing in.',
      );
    }
    const updated: GatewayProfile = {
      ...profile,
      authMode,
      secretStorageKey:
        authMode === 'none'
          ? undefined
          : (profile.secretStorageKey ?? profileSecretStorageKey(profile.id)),
    };
    await get().saveProfile(updated, secret, personSession, verification, options);
    options?.onCommitted?.();
    await AsyncStorage.removeItem(SIGNED_OUT_KEY);
    set({ signedOut: false });
    if (profileId === get().activeProfileId) {
      const auth = await authCredentialsForProfile(updated);
      const authHeaders = gatewayHttpAuthHeaders(auth);
      const state = get();
      const transition = connectionIdentityTransition(state, {
        url: updated.url,
        profileId: updated.id,
        authMode,
        authHeaders,
      });
      set({
        activeProfileAuthMode: authMode,
        activeProfileHttpAuthHeaders: authHeaders,
        ...transition.patch,
      });
      if (transition.changed) {
        resetFarmState();
        probeAttemptTracker.invalidate();
      }

      await state.client?.setConnection(updated.url, auth, transition.changed);
    }
  },

  deleteProfile: async (profileId: string) => {
    const profile = get().profiles.find((candidate) => candidate.id === profileId);
    if (!profile || profile.readonly) return { deviceStillListed: false };
    // The gateway revokes the session when it answers, unless another saved profile may still use
    // it. The login stored for this profile ends either way.
    const deviceStillListed = !(await endGatewayProfilePersonLogin(
      profile,
      get().profiles,
      (credentials) => signOutGatewayDevice(profile.url, credentials, PROFILE_SIGN_OUT_TIMEOUTS),
    ));
    const profiles = await serializeProfileStorageMutation(async () => {
      const nextProfiles = mergeGatewayProfiles(
        get().profiles.filter((candidate) => candidate.id !== profileId),
      );
      await AsyncStorage.setItem(
        GATEWAY_PROFILES_KEY,
        JSON.stringify(sanitizeGatewayProfilesForStorage(nextProfiles)),
      );
      set({ profiles: nextProfiles });
      return nextProfiles;
    });
    await forgetGatewayProfileSecret(profile);
    if (profileId !== get().activeProfileId) {
      return { deviceStillListed };
    }
    const state = get();
    const nextProfile = profiles[0] ?? null;
    if (!nextProfile) {
      await AsyncStorage.removeItem(ACTIVE_GATEWAY_PROFILE_KEY);
      await AsyncStorage.removeItem(GATEWAY_URL_KEY);
      set({
        profiles,
        activeProfileId: '',
        activeProfileAuthMode: 'none',
        activeProfileHttpAuthHeaders: {},
        gatewayUrl: '',
        principalId: null,
        workspaceAccess: 'none',
        authorityEpoch: get().authorityEpoch + 1,
        lastSyncError: null,
        ...livenessPatch(INITIAL_CONNECTION_LIVENESS),
        gatewayCompatibilityHint: null,
      });
      probeAttemptTracker.invalidate();
      resetFarmState();

      set({ personSession: null });
      await state.client?.setConnection('', {}, false, 'profile-change');
      return { deviceStillListed };
    }
    await AsyncStorage.setItem(ACTIVE_GATEWAY_PROFILE_KEY, nextProfile.id);
    await AsyncStorage.setItem(GATEWAY_URL_KEY, nextProfile.url);
    const auth = await authCredentialsForProfile(nextProfile);
    const authMode = nextProfile.authMode ?? 'none';
    const authHeaders = gatewayHttpAuthHeaders(auth);
    const transition = connectionIdentityTransition(state, {
      url: nextProfile.url,
      profileId: nextProfile.id,
      authMode,
      authHeaders,
    });
    set({
      profiles,
      activeProfileId: nextProfile.id,
      activeProfileAuthMode: authMode,
      activeProfileHttpAuthHeaders: authHeaders,
      gatewayUrl: nextProfile.url,
      ...transition.patch,
    });
    if (transition.changed) {
      resetFarmState();
      probeAttemptTracker.invalidate();
    }

    await state.client?.setConnection(nextProfile.url, auth, transition.changed, 'profile-change');
    return { deviceStillListed };
  },

  resetSavedProfiles: async () => {
    const profiles = mergeGatewayProfiles([]);
    const preservedSecretKeys = new Set(
      profiles.flatMap((profile) =>
        profile.authMode !== 'none' && profile.secretStorageKey ? [profile.secretStorageKey] : [],
      ),
    );
    const rawSavedProfiles = await readSavedProfiles();
    const personLogins = await Promise.all(get().profiles.map(readGatewayProfilePersonSession));
    if (personLogins.some(Boolean))
      throw new Error('Sign out person profiles before resetting saved profiles.');
    const removableProfiles = [...get().profiles, ...rawSavedProfiles].filter(
      (profile) =>
        !preservedSecretKeys.has(profile.secretStorageKey ?? profileSecretStorageKey(profile.id)),
    );
    await Promise.all(removableProfiles.map((profile) => forgetGatewayProfileSecret(profile)));
    await serializeProfileStorageMutation(async () => {
      await AsyncStorage.removeItem(GATEWAY_PROFILES_KEY);
      set({ profiles });
    });

    const nextProfile = profiles[0] ?? null;
    const state = get();
    if (!nextProfile) {
      await AsyncStorage.removeItem(ACTIVE_GATEWAY_PROFILE_KEY);
      await AsyncStorage.removeItem(GATEWAY_URL_KEY);
      set({
        profiles,
        activeProfileId: '',
        activeProfileAuthMode: 'none',
        activeProfileHttpAuthHeaders: {},
        gatewayUrl: '',
        principalId: null,
        workspaceAccess: 'none',
        authorityEpoch: get().authorityEpoch + 1,
        lastSyncError: null,
        ...livenessPatch(INITIAL_CONNECTION_LIVENESS),
        gatewayCompatibilityHint: null,
      });
      probeAttemptTracker.invalidate();
      resetFarmState();

      set({ personSession: null });
      await state.client?.setConnection('', {}, false, 'profile-change');
      return;
    }

    await AsyncStorage.setItem(ACTIVE_GATEWAY_PROFILE_KEY, nextProfile.id);
    await AsyncStorage.setItem(GATEWAY_URL_KEY, nextProfile.url);
    const auth = await authCredentialsForProfile(nextProfile);
    const authMode = nextProfile.authMode ?? 'none';
    const authHeaders = gatewayHttpAuthHeaders(auth);
    const transition = connectionIdentityTransition(state, {
      url: nextProfile.url,
      profileId: nextProfile.id,
      authMode,
      authHeaders,
    });
    set({
      profiles,
      activeProfileId: nextProfile.id,
      activeProfileAuthMode: authMode,
      activeProfileHttpAuthHeaders: authHeaders,
      gatewayUrl: nextProfile.url,
      ...transition.patch,
    });
    if (transition.changed) {
      resetFarmState();
      probeAttemptTracker.invalidate();
    }

    await state.client?.setConnection(nextProfile.url, auth, transition.changed, 'profile-change');
  },

  signOut: async () => {
    await signOutAccount({
      forgetLogin: async () => {
        const profile = get().profiles.find((p) => p.id === get().activeProfileId);
        await get().client?.clearAccountSession();
        if (profile) await forgetGatewayProfileSecret(profile);
        await AsyncStorage.setItem(SIGNED_OUT_KEY, 'true');
      },
      closeSession: () => {
        networkSubscription?.remove();
        networkSubscription = null;
        get().client?.disconnect();
        probeAttemptTracker.invalidate();
        resetFarmState();
        set((state) => ({
          signedOut: true,
          personSession: null,
          client: null,
          principalId: null,
          workspaceAccess: 'none',
          activeProfileHttpAuthHeaders: {},
          authorityEpoch: state.authorityEpoch + 1,
          status: 'disconnected',
          ...livenessPatch(INITIAL_CONNECTION_LIVENESS),
        }));
      },
    });
  },

  connect: () => {
    if (get().signedOut) return;
    if (get().client) get().client!.connect();
    else void get().init();
  },

  retryConnection: async () => {
    if (get().signedOut) return { ok: false, error: 'Sign in or pair to connect.' };
    get().client?.reconnect();
    return get().testConnection();
  },

  disconnect: () => {
    networkSubscription?.remove();
    networkSubscription = null;
    get().client?.disconnect();
  },

  probeConnection: async () => {
    const client = get().client;
    if (!client) {
      const liveness = livenessAfterFailure(
        livenessFromStore(get()),
        'disconnected',
        new Error('Gateway client is not connected'),
      );
      set({ ...livenessPatch(liveness), probeInProgress: false });
      return { ok: false, error: liveness.lastError ?? 'Gateway is not connected.' };
    }

    const attempt = probeAttemptTracker.begin();
    const profileUrl = get().gatewayUrl;
    const profileId = get().activeProfileId;
    const connectionGeneration = client.connectionGeneration;
    const startedIdentity = {
      client,
      gatewayUrl: profileUrl,
      profileId,
      connectionGeneration,
    };
    const currentIdentity = () => ({
      client: get().client ?? {},
      gatewayUrl: get().gatewayUrl,
      profileId: get().activeProfileId,
      connectionGeneration: client.connectionGeneration,
    });
    const probeIsCurrent = () =>
      probeAttemptTracker.isCurrent(attempt) &&
      isCurrentConnectionProbe(startedIdentity, currentIdentity());
    const failForInvalidation = (): ConnectionProbeResult | null => {
      const invalidation = connectionProbeInvalidation(
        startedIdentity,
        currentIdentity(),
        probeAttemptTracker.isCurrent(attempt),
      );
      if (!invalidation) return null;
      if (invalidation.kind === 'transport') {
        const liveness = livenessAfterFailure(
          livenessFromStore(get()),
          client.connectionState,
          new Error(invalidation.error),
        );
        set(livenessPatch(liveness));
        return {
          ok: false,
          error: liveness.lastError ?? invalidation.error,
        };
      }
      return { ok: false, error: invalidation.error };
    };
    set({ probeInProgress: true });
    try {
      const activeProfile = gatewayProfileForConnection(get().profiles, profileUrl, profileId);
      const auth = activeProfile ? await authCredentialsForProfile(activeProfile) : {};
      const outcome = await runConnectionProbe({
        client,
        gatewayUrl: profileUrl,
        auth,
        appActive: AppState.currentState === 'active',
        timeoutMs: LIVENESS_PROBE_TIMEOUT_MS,
        isCurrent: probeIsCurrent,
      });
      const invalidationFailure = failForInvalidation();
      if (invalidationFailure) return invalidationFailure;
      if (!outcome.result.ok) {
        const liveness = livenessAfterFailure(
          livenessFromStore(get()),
          client.connectionState,
          new Error(outcome.result.error),
        );
        set(livenessPatch(liveness));
        return {
          ok: false,
          error: liveness.lastError ?? outcome.result.error,
        };
      }
      const liveness = livenessAfterSuccess(
        livenessFromStore(get()),
        Date.now(),
        outcome.result.latencyMs,
      );
      set({
        ...livenessPatch(liveness),
        healthStatus: outcome.activeTransportProven ? liveness.status : 'socket-up-not-proven',
        gatewayCompatibilityHint: outcome.compatibilityHint,
      });
      return outcome.result;
    } catch (error) {
      const invalidationFailure = failForInvalidation();
      if (invalidationFailure) return invalidationFailure;
      const liveness = livenessAfterFailure(
        livenessFromStore(get()),
        client.connectionState,
        error,
      );
      set(livenessPatch(liveness));
      return { ok: false, error: liveness.lastError ?? 'Gateway did not answer.' };
    } finally {
      if (probeAttemptTracker.isCurrent(attempt)) {
        set({ probeInProgress: false });
      }
    }
  },

  testConnection: () => get().probeConnection(),
}));

async function authCredentialsForProfile(profile: GatewayProfile): Promise<GatewayAuthCredentials> {
  return (await prepareGatewayProfileLogin(profile)).credentials;
}

async function readSavedProfiles(): Promise<GatewayProfile[]> {
  const raw = await AsyncStorage.getItem(GATEWAY_PROFILES_KEY);
  return parseGatewayProfilesFromStorage(raw);
}

function livenessFromStore(
  state: Pick<
    ConnectionStore,
    | 'healthStatus'
    | 'lastSuccessfulProbeAt'
    | 'lastProbeLatencyMs'
    | 'lastProbeError'
    | 'consecutiveProbeFailures'
  >,
): ConnectionLiveness {
  return {
    status: state.healthStatus,
    lastSuccessAt: state.lastSuccessfulProbeAt,
    lastLatencyMs: state.lastProbeLatencyMs,
    lastError: state.lastProbeError,
    consecutiveFailures: state.consecutiveProbeFailures,
  };
}

function livenessPatch(liveness: ConnectionLiveness) {
  return {
    healthStatus: liveness.status,
    lastSuccessfulProbeAt: liveness.lastSuccessAt,
    lastProbeLatencyMs: liveness.lastLatencyMs,
    lastProbeError: liveness.lastError,
    consecutiveProbeFailures: liveness.consecutiveFailures,
  };
}

function connectionIdentityTransition(
  current: Pick<
    ConnectionStore,
    | 'gatewayUrl'
    | 'activeProfileId'
    | 'activeProfileAuthMode'
    | 'activeProfileHttpAuthHeaders'
    | 'authorityEpoch'
  >,
  next: {
    url: string;
    profileId: string;
    authMode: GatewayProfileAuthMode;
    authHeaders: GatewayHttpAuthHeaders;
  },
) {
  const changed =
    current.gatewayUrl !== next.url ||
    current.activeProfileId !== next.profileId ||
    current.activeProfileAuthMode !== next.authMode ||
    current.activeProfileHttpAuthHeaders.Authorization !== next.authHeaders.Authorization;
  return {
    changed,
    patch: changed
      ? {
          principalId: null,
          workspaceAccess: 'none' as const,
          startupWorkspace: null,
          authorityEpoch: current.authorityEpoch + 1,
          lastSyncError: null,
          ...livenessPatch(INITIAL_CONNECTION_LIVENESS),
          gatewayCompatibilityHint: null,
          probeInProgress: false,
        }
      : {},
  };
}
