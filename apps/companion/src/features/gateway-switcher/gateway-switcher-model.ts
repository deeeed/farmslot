import type { GatewayProfile } from '../../lib/gateway-profiles';

/** What the header pill and the current row call the gateway in use. */
export function currentGatewayName(
  profile: Pick<GatewayProfile, 'name'> | undefined,
  gatewayUrl: string,
): string {
  if (profile) return profile.name;
  return URL.canParse(gatewayUrl) ? new URL(gatewayUrl).host : 'No gateway';
}

/** Whether `profileId` is the gateway in use: signed out, the saved selection is not connected. */
export function isCurrentGateway(
  state: { activeProfileId: string; signedOut: boolean },
  profileId: string,
): boolean {
  return state.activeProfileId === profileId && !state.signedOut;
}
