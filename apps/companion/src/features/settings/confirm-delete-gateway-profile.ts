import { showConfirm, toast } from '../../lib/feedback';
import {
  type GatewayProfile,
  profilesSharingPersonLogin,
  readGatewayProfilePersonSession,
} from '../../lib/gateway-profiles';
import type { ProfileDeleteResult } from '../../store/connection';

import { formatSettingsError } from './settings-errors';

export interface ConfirmDeleteGatewayProfileInput {
  profile: GatewayProfile;
  activeProfileId: string | undefined;
  profiles: GatewayProfile[];
  deleteProfile: (profileId: string) => Promise<ProfileDeleteResult>;
  connect: () => void;
}

export async function confirmDeleteGatewayProfile({
  profile,
  activeProfileId,
  profiles,
  deleteProfile,
  connect,
}: ConfirmDeleteGatewayProfileInput): Promise<void> {
  if (profile.readonly) return;
  const isActive = profile.id === activeProfileId;
  let signedIn = false;
  let sharedWith: GatewayProfile[] = [];
  try {
    signedIn = (await readGatewayProfilePersonSession(profile)) !== null;
  } catch {
    // Session read failure during pre-delete confirmation defaults conservatively to signed-out.
    signedIn = false;
  }
  if (signedIn) {
    try {
      sharedWith = await profilesSharingPersonLogin(profile, profiles);
    } catch {
      // Shared-login lookup failure during pre-delete confirmation defaults conservatively to unshared.
      sharedWith = [];
    }
  }
  const signsOut = signedIn && sharedWith.length === 0;
  const message = signsOut
    ? [`Signs this device out of ${profile.name} and removes the profile.`]
    : signedIn
      ? [
          `Removes the profile. This device stays signed in to the gateway, because ${sharedWith.map((other) => other.name).join(', ')} may use the same sign-in.`,
        ]
      : isActive
        ? []
        : ['The saved profile and its credential will be removed.'];
  if (isActive) {
    message.push('This is the active profile. Farmslot will switch to the next available profile.');
  }
  showConfirm(`Delete ${profile.name}?`, message.join(' '), [
    { text: 'Cancel', style: 'cancel' },
    {
      text: signsOut ? 'Sign out and delete' : 'Delete profile',
      style: 'destructive',
      onPress: () => {
        void deleteProfile(profile.id)
          .then(({ deviceStillListed }) => {
            if (deviceStillListed) {
              toast.warn(
                'Profile deleted',
                `${profile.name} did not confirm the sign-out, so it may still list this device. Its sign-in is gone from this device; revoke the device in Command Center to end it there too.`,
              );
            }
            connect();
          })
          .catch((error: unknown) =>
            toast.error('Profile delete failed', formatSettingsError(error)),
          );
      },
    },
  ]);
}
