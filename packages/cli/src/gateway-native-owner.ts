import { existsSync, readFileSync } from 'node:fs';

import { credentialStorePath } from '@farmslot/credential-store';

import { checkoutEnvHasNativeOwner } from './onboarding/init.js';
import { repoRoot } from './onboarding/workspace.js';
import {
  gatewayPlistPath,
  sameRealPath,
  type ServiceHost,
  systemServiceHost,
} from './gateway-service.js';
import { plistString } from './plist-xml.js';

/**
 * Whether the gateway of this farm home names its native owner, rather than inferring the sole
 * admin. A Mac may run a production and a development gateway, each on its own home.
 */
export function gatewayNativeOwnerConfigured(host: ServiceHost = systemServiceHost()): boolean {
  const store = credentialStorePath();
  try {
    for (const instance of ['prod', 'dev'] as const) {
      const plistPath = gatewayPlistPath(host, instance);
      if (!existsSync(plistPath)) continue;
      const plistText = readFileSync(plistPath, 'utf8');
      const jobStore = credentialStorePath({
        FARMSLOT_HOME: plistString(plistText, 'FARMSLOT_HOME'),
      });
      if (!sameRealPath(jobStore, store)) continue;
      if (plistString(plistText, 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID')?.trim()) return true;
      const workingDir = plistString(plistText, 'WorkingDirectory')?.trim();
      return Boolean(workingDir && checkoutEnvHasNativeOwner(workingDir));
    }
  } catch {
    // An unreadable launchd plist cannot show an owner, and the shell's own settings are not the
    // gateway's. Callers then ask for the owner, which is the safe answer.
    return false;
  }
  if (process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID?.trim()) return true;
  return checkoutEnvHasNativeOwner(repoRoot());
}
