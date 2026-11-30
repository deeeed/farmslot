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

/** Owns Settings profile sign-in serialization, gateway exchange, and save/rollback orchestration. */
export function useGatewaySignInController(options: GatewaySignInControllerOptions) {
  const { activeProfile, profileName, urlInput, profileKind, authMode, setAuthMode } = options;
  const { connect, saveProfile, setProfileAuth } = useConnectionStore();
  const [authSecret, setAuthSecret] = useState('');
  const [authUsername, setAuthUsername] = useState('');
  const [authUsernameShown, setAuthUsernameShown] = useState(false);
  // One profile sign-in at a time: a second submit could mint a session the first save refuses.
  const signInBusy = useRef(false);
  const [signingIn, setSigningIn] = useState(false);

  useEffect(() => {
    let disposed = false;
    setAuthMode(activeProfile?.authMode ?? 'none');
    setAuthSecret('');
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
    url: string,
    profile?: GatewayProfile,
  ): Promise<CompanionProfileAuth | null> => {
    try {
      const auth = await resolveCompanionSignIn(url, authSecret, {
        username: authUsername,
        heldSession: profile ? await readGatewayProfilePersonSession(profile) : null,
      });
      setAuthSecret('');
      return auth;
    } catch (error) {
      if (hasAuthErrorCode(error, 'PRINCIPAL_REQUIRED')) setAuthUsernameShown(true);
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
      authMode,
    };
    const kindUrlError = gatewayProfileKindUrlError(profile);
    if (kindUrlError) {
      Alert.alert('Invalid profile kind', kindUrlError);
      return;
    }
    const auth = await signInForProfile(url);
    if (!auth) return;
    const savedProfile: GatewayProfile = { ...profile, authMode: auth.authMode };
    try {
      await keepCompanionSignIn(
        auth,
        ({ onReplace }) =>
          saveProfile(savedProfile, auth.secret, auth.personSession, auth.verification, {
            onReplace,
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
    const auth = await signInForProfile(activeProfile.url, activeProfile);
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
    signingIn,
    handleAddProfile: () => serializeSignIn(addProfile),
    handleSaveAuth: () => serializeSignIn(saveAuth),
  };
}
