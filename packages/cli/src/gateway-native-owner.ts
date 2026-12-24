import { existsSync, readFileSync } from 'node:fs';

import { checkoutEnvHasNativeOwner } from './onboarding/init.js';
import { repoRoot } from './onboarding/workspace.js';
import { gatewayPlistPath, plistString, systemServiceHost } from './gateway-service.js';

/** Whether this host's gateway names its native owner, rather than inferring the sole admin. */
export function gatewayNativeOwnerConfigured(): boolean {
  try {
    const plistPath = gatewayPlistPath(systemServiceHost(), 'prod');
    if (existsSync(plistPath)) {
      const plistText = readFileSync(plistPath, 'utf8');
      if (plistString(plistText, 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID')?.trim()) return true;
      const workingDir = plistString(plistText, 'WorkingDirectory')?.trim();
      if (workingDir && checkoutEnvHasNativeOwner(workingDir)) return true;
      return false;
    }
  } catch {
    // An unreadable launchd plist cannot show an owner, and the shell's own settings are not the
    // gateway's. Callers then ask for the owner, which is the safe answer.
    return false;
  }
  if (process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID?.trim()) return true;
  return checkoutEnvHasNativeOwner(repoRoot());
}
