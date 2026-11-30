import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';

import { hasAuthErrorCode } from '@farmslot/protocol';

import {
  type GatewayProfile,
  type GatewayProfileAuthMode,
  gatewayProfileKindUrlError,
  mobileGatewayProfileUrlError,
  readGatewayProfilePersonSession,
  readGatewayProfileSecret,
} from '../../lib/gateway-profiles';
import {
  type CompanionProfileAuth,
  keepCompanionSignIn,
  resolveCompanionSignIn,
  signInFieldMissing,
} from '../../lib/gateway-sign-in';
import { useConnectionStore } from '../../store/connection';

export interface GatewaySignInControllerOptions {
  activeProfile: GatewayProfile | undefined;
  profileName: string;
  urlInput: string;
  profileKind: GatewayProfile['kind'];
  authMode: GatewayProfileAuthMode;
  setAuthMode: (mode: GatewayProfileAuthMode) => void;
}

function makeCustomProfileId(): string {
  return `custom-${Date.now()}`;
}

export interface ScopedSignInInput {
  secret: string;
  username: string;
}

export interface ScopedProfileSignInState {
  activeProfile: ScopedSignInInput;
  addProfile: ScopedSignInInput;
}

/**
 * Keeps credential inputs strictly isolated between editing the active profile and adding a new
 * profile URL, so a password or token entered for the active profile is never sent to another URL.
 */
export function scopedSignInInputFor(
  scope: 'active-profile' | 'add-profile',
  state: ScopedProfileSignInState,
): ScopedSignInInput {
  return scope === 'active-profile' ? state.activeProfile : state.addProfile;
}

/** Owns Settings profile sign-in serialization, gateway exchange, and save/rollback orchestration. */
export function useGatewaySignInController(options: GatewaySignInControllerOptions) {
  const { activeProfile, profileName, urlInput, profileKind, setAuthMode } = options;
  const { connect, saveProfile, setProfileAuth } = useConnectionStore();
  // Active-profile credential state (never shared with "Add Profile from URL").
  const [authSecret, setAuthSecret] = useState('');
  const [authUsername, setAuthUsername] = useState('');
  const [authUsernameShown, setAuthUsernameShown] = useState(false);
  // Dedicated credential state for "Add Profile from URL" so active-profile secrets never leak.
  const [addProfileAuthSecret, setAddProfileAuthSecret] = useState('');
  const [addProfileAuthUsername, setAddProfileAuthUsername] = useState('');
  const [addProfileAuthUsernameShown, setAddProfileAuthUsernameShown] = useState(false);
  // One profile sign-in at a time: a second submit could mint a session the first save refuses.
  const signInBusy = useRef(false);
  const [signingIn, setSigningIn] = useState(false);

  useEffect(() => {
    let disposed = false;
    setAuthMode(activeProfile?.authMode ?? 'none');
    setAuthSecret('');
    setAuthUsername('');
    setAuthUsernameShown(false);
    if (!activeProfile) return;
    readGatewayProfileSecret(activeProfile)
      .then((secret) => {
        if (!disposed) setAuthSecret(secret ?? '');
      })
      .catch((error: Error) => {
        if (!disposed) Alert.alert('Credential load failed', error.message);
      });
    return () => {
      disposed = true;
    };
  }, [activeProfile, setAuthMode]);

  const serializeSignIn = async (work: () => Promise<void>) => {
    if (signInBusy.current) return;
    signInBusy.current = true;
    setSigningIn(true);
    try {
      await work();
    } finally {
      signInBusy.current = false;
      setSigningIn(false);
    }
  };

  /** The one sign-in field: a password or code becomes a device session; only that is saved. */
  const signInForProfile = async (
    scope: 'active-profile' | 'add-profile',
    url: string,
    profile?: GatewayProfile,
  ): Promise<CompanionProfileAuth | null> => {
    const input = scopedSignInInputFor(scope, {
      activeProfile: { secret: authSecret, username: authUsername },
      addProfile: { secret: addProfileAuthSecret, username: addProfileAuthUsername },
    });
    const clearSecret =
      scope === 'active-profile'
        ? () => setAuthSecret('')
        : () => {
            setAddProfileAuthSecret('');
            setAddProfileAuthUsername('');
            setAddProfileAuthUsernameShown(false);
          };
    const showUsername =
      scope === 'active-profile'
        ? () => setAuthUsernameShown(true)
        : () => setAddProfileAuthUsernameShown(true);
    try {
      const auth = await resolveCompanionSignIn(url, input.secret, {
        username: input.username,
        heldSession: profile ? await readGatewayProfilePersonSession(profile) : null,
      });
      clearSecret();
      return auth;
    } catch (error) {
      if (hasAuthErrorCode(error, 'PRINCIPAL_REQUIRED')) showUsername();
      Alert.alert('Sign-in failed', error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  const addProfile = async () => {
    const name = profileName.trim();
    const url = urlInput.trim();
    if (!name) {
      Alert.alert('Missing name', 'Enter a profile name.');
      return;
    }
    const urlError = mobileGatewayProfileUrlError(url);
    if (urlError) {
      Alert.alert('Invalid URL', urlError);
      return;
    }
    const profile: GatewayProfile = {
      id: makeCustomProfileId(),
      name,
      url,
      kind: profileKind,
      authMode: 'none',
    };
    const kindUrlError = gatewayProfileKindUrlError(profile);
    if (kindUrlError) {
      Alert.alert('Invalid profile kind', kindUrlError);
      return;
    }
    const auth = await signInForProfile('add-profile', url);
    if (!auth) return;
    const savedProfile: GatewayProfile = { ...profile, authMode: auth.authMode };
    try {
      await keepCompanionSignIn(
        auth,
        ({ onReplace, onCommitted }) =>
          saveProfile(savedProfile, auth.secret, auth.personSession, auth.verification, {
            onReplace,
            onCommitted,
          }),
        { profile: savedProfile },
      );
    } catch (error) {
      Alert.alert('Save failed', error instanceof Error ? error.message : String(error));
      return;
    }
    Alert.alert(
      'Profile saved',
      `${profile.name} was saved. Use “Switch to this” to switch to it.`,
    );
  };

  const saveAuth = async () => {
    if (!activeProfile) return;
    if (signInFieldMissing(activeProfile.authMode, authSecret)) {
      Alert.alert(
        'Missing credential',
        `Enter a password, pairing code, or token for ${activeProfile.name}.`,
      );
      return;
    }
    const auth = await signInForProfile('active-profile', activeProfile.url, activeProfile);
    if (!auth) return;
    const targetProfile: GatewayProfile = { ...activeProfile, authMode: auth.authMode };
    try {
      await keepCompanionSignIn(
        auth,
        ({ onReplace, onCommitted }) =>
          setProfileAuth(
            activeProfile.id,
            auth.authMode,
            auth.secret ?? '',
            auth.personSession,
            auth.verification,
            { onReplace, onCommitted },
          ),
        { profile: targetProfile },
      );
    } catch (error) {
      Alert.alert('Save failed', error instanceof Error ? error.message : String(error));
      return;
    }
    connect();
  };

  return {
    authSecret,
    setAuthSecret,
    authUsername,
    setAuthUsername,
    authUsernameShown,
    setAuthUsernameShown,
    addProfileAuthSecret,
    setAddProfileAuthSecret,
    addProfileAuthUsername,
    setAddProfileAuthUsername,
    addProfileAuthUsernameShown,
    setAddProfileAuthUsernameShown,
    signingIn,
    handleAddProfile: () => serializeSignIn(addProfile),
    handleSaveAuth: () => serializeSignIn(saveAuth),
  };
}
