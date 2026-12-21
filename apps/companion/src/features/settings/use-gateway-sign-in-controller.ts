import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { hasAuthErrorCode } from '@farmslot/protocol';

import { toast } from '../../lib/feedback';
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
  profileId?: string;
  targetUrl?: string;
}

export interface ScopedProfileSignInState {
  activeProfile: ScopedSignInInput;
  addProfile: ScopedSignInInput;
}

/**
 * Keeps credential inputs strictly isolated between editing the active profile and adding a new
 * profile URL, and bound to the target URL/profile they were typed for, so a password or token
 * entered for one gateway is never sent to another.
 */
export function scopedSignInInputFor(
  scope: 'active-profile' | 'add-profile',
  state: ScopedProfileSignInState,
  targetUrl?: string,
  targetProfileId?: string,
): ScopedSignInInput {
  const input = scope === 'active-profile' ? state.activeProfile : state.addProfile;
  const hasDraft = input.secret.length > 0 || input.username.length > 0;
  if (
    hasDraft &&
    ((targetUrl !== undefined && input.targetUrl !== undefined && input.targetUrl !== targetUrl) ||
      (targetProfileId !== undefined &&
        input.profileId !== undefined &&
        input.profileId !== targetProfileId))
  ) {
    throw new Error('Gateway URL changed. Re-enter credentials for the current URL.');
  }
  return input;
}

type ConnectionState = ReturnType<typeof useConnectionStore.getState>;

const selectSignIn = (s: ConnectionState) => ({
  connect: s.connect,
  saveProfile: s.saveProfile,
  setProfileAuth: s.setProfileAuth,
});

/** Owns Settings profile sign-in serialization, gateway exchange, and save/rollback orchestration. */
export function useGatewaySignInController(options: GatewaySignInControllerOptions) {
  const { activeProfile, profileName, urlInput, profileKind, setAuthMode } = options;
  const { connect, saveProfile, setProfileAuth } = useConnectionStore(useShallow(selectSignIn));
  const trimmedUrlInput = urlInput.trim();
  const activeProfileTargetUrl = activeProfile?.url.trim() ?? '';
  // Active-profile credential state, bound to the profile ID & URL it was typed or loaded for.
  const [authSecret, setAuthSecretState] = useState('');
  const [authUsername, setAuthUsernameState] = useState('');
  const [authUsernameShown, setAuthUsernameShown] = useState(false);
  const [activeProfileDraftOrigin, setActiveProfileDraftOrigin] = useState<{
    profileId: string | undefined;
    targetUrl: string;
  }>({
    profileId: activeProfile?.id,
    targetUrl: activeProfileTargetUrl,
  });
  // Dedicated credential state for "Add Profile from URL", bound to the URL it was entered for.
  const [addProfileTargetUrl, setAddProfileTargetUrl] = useState(trimmedUrlInput);
  const [addProfileAuthSecret, setAddProfileAuthSecretState] = useState('');
  const [addProfileAuthUsername, setAddProfileAuthUsernameState] = useState('');
  const [addProfileAuthUsernameShown, setAddProfileAuthUsernameShown] = useState(false);
  const lastAddProfileContext = useRef<{ url: string; activeProfileId: string | undefined }>({
    url: trimmedUrlInput,
    activeProfileId: activeProfile?.id,
  });
  // One profile sign-in at a time: a second submit could mint a session the first save refuses.
  const signInBusy = useRef(false);
  const [signingIn, setSigningIn] = useState(false);

  const clearActiveProfileDraft = () => {
    setActiveProfileDraftOrigin({
      profileId: activeProfile?.id,
      targetUrl: activeProfileTargetUrl,
    });
    setAuthSecretState('');
    setAuthUsernameState('');
    setAuthUsernameShown(false);
  };

  const setAuthSecret = (secret: string) => {
    setActiveProfileDraftOrigin({
      profileId: activeProfile?.id,
      targetUrl: activeProfileTargetUrl,
    });
    setAuthSecretState(secret);
  };

  const setAuthUsername = (username: string) => {
    setActiveProfileDraftOrigin({
      profileId: activeProfile?.id,
      targetUrl: activeProfileTargetUrl,
    });
    setAuthUsernameState(username);
  };

  const clearAddProfileDraft = () => {
    setAddProfileTargetUrl(trimmedUrlInput);
    setAddProfileAuthSecretState('');
    setAddProfileAuthUsernameState('');
    setAddProfileAuthUsernameShown(false);
  };

  const setAddProfileAuthSecret = (secret: string) => {
    setAddProfileTargetUrl(trimmedUrlInput);
    setAddProfileAuthSecretState(secret);
  };

  const setAddProfileAuthUsername = (username: string) => {
    setAddProfileTargetUrl(trimmedUrlInput);
    setAddProfileAuthUsernameState(username);
  };

  useEffect(() => {
    const previous = lastAddProfileContext.current;
    if (previous.url !== trimmedUrlInput || previous.activeProfileId !== activeProfile?.id) {
      lastAddProfileContext.current = {
        url: trimmedUrlInput,
        activeProfileId: activeProfile?.id,
      };
      setAddProfileTargetUrl(trimmedUrlInput);
      setAddProfileAuthSecretState('');
      setAddProfileAuthUsernameState('');
      setAddProfileAuthUsernameShown(false);
    }
  }, [trimmedUrlInput, activeProfile?.id]);

  useEffect(() => {
    let disposed = false;
    setAuthMode(activeProfile?.authMode ?? 'none');
    setActiveProfileDraftOrigin({
      profileId: activeProfile?.id,
      targetUrl: activeProfile?.url.trim() ?? '',
    });
    setAuthSecretState('');
    setAuthUsernameState('');
    setAuthUsernameShown(false);
    if (!activeProfile) return;
    readGatewayProfileSecret(activeProfile)
      .then((secret) => {
        if (!disposed) {
          setActiveProfileDraftOrigin({
            profileId: activeProfile.id,
            targetUrl: activeProfile.url.trim(),
          });
          setAuthSecretState(secret ?? '');
        }
      })
      .catch((error: Error) => {
        if (!disposed) toast.error('Credential load failed', error.message);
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
    const clearSecret =
      scope === 'active-profile' ? () => setAuthSecretState('') : () => clearAddProfileDraft();
    const showUsername =
      scope === 'active-profile'
        ? () => setAuthUsernameShown(true)
        : () => setAddProfileAuthUsernameShown(true);
    try {
      const input = scopedSignInInputFor(
        scope,
        {
          activeProfile: {
            secret: authSecret,
            username: authUsername,
            profileId: activeProfileDraftOrigin.profileId,
            targetUrl: activeProfileDraftOrigin.targetUrl,
          },
          addProfile: {
            secret: addProfileAuthSecret,
            username: addProfileAuthUsername,
            targetUrl: addProfileTargetUrl,
          },
        },
        url.trim(),
        scope === 'active-profile' ? profile?.id : undefined,
      );
      const auth = await resolveCompanionSignIn(url, input.secret, {
        username: input.username,
        heldSession: profile ? await readGatewayProfilePersonSession(profile) : null,
      });
      clearSecret();
      return auth;
    } catch (error) {
      if (hasAuthErrorCode(error, 'PRINCIPAL_REQUIRED')) showUsername();
      if (error instanceof Error && error.message.includes('Gateway URL changed')) {
        if (scope === 'active-profile') clearActiveProfileDraft();
        else clearAddProfileDraft();
      }
      toast.error('Sign-in failed', error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  const addProfile = async () => {
    const name = profileName.trim();
    const url = urlInput.trim();
    if (!name) {
      toast.warn('Missing name', 'Enter a profile name.');
      return;
    }
    const urlError = mobileGatewayProfileUrlError(url);
    if (urlError) {
      toast.error('Invalid URL', urlError);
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
      toast.error('Invalid profile kind', kindUrlError);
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
      toast.error('Save failed', error instanceof Error ? error.message : String(error));
      return;
    }
    toast.success(
      'Profile saved',
      `${profile.name} was saved. Use “Switch to this” to switch to it.`,
    );
  };

  const saveAuth = async () => {
    if (!activeProfile) return;
    if (signInFieldMissing(activeProfile.authMode, authSecret)) {
      toast.warn(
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
      toast.error('Save failed', error instanceof Error ? error.message : String(error));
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
    clearAddProfileDraft,
    signingIn,
    handleAddProfile: () => serializeSignIn(addProfile),
    handleSaveAuth: () => serializeSignIn(saveAuth),
  };
}
