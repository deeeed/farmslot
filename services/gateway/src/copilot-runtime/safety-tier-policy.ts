import type { CopilotRuntimeSession, CopilotStartParams } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

export type CopilotResolvedSafetyTier = 'sandboxed' | 'dangerous';

export interface CopilotStartSafetyTierInput {
  continuation: boolean;
  localAutostart: boolean;
  isRotate: boolean;
  rotateFromActive: boolean;
  requestedSafetyTier: CopilotStartParams['safetyTier'];
  sessionSafetyTier: CopilotRuntimeSession['safetyTier'];
  autostartSafetyTier: CopilotRuntimeSession['autostartSafetyTier'];
  effectiveAutostartTier: CopilotRuntimeSession['safetyTier'];
  resumePendingRolloverSafetyTier?: CopilotResolvedSafetyTier;
  dangerousAutostartEnabled: boolean;
  checkReusableDangerousApproval: () => Promise<boolean>;
}

export interface CopilotStartSafetyTierResolution {
  safetyTier: CopilotResolvedSafetyTier;
  requiresConfirmation: boolean;
  postRetireCheckoutPolicy: 'none' | 'fallback-sandboxed' | 'throw';
}

const FULL_AUTO_ERROR = 'Co-Pilot supports sandboxed or explicitly confirmed dangerous starts';

async function resolveManualStartSafetyTier(
  input: CopilotStartSafetyTierInput,
): Promise<CopilotStartSafetyTierResolution> {
  if (input.requestedSafetyTier === 'sandboxed') {
    return {
      safetyTier: 'sandboxed',
      requiresConfirmation: false,
      postRetireCheckoutPolicy: 'none',
    };
  }
  if (input.requestedSafetyTier === 'dangerous') {
    return {
      safetyTier: 'dangerous',
      requiresConfirmation: true,
      postRetireCheckoutPolicy: 'throw',
    };
  }
  // Host-wide dangerous autostart policy lets omitted-tier manual starts and rotations launch
  // in dangerous mode even after git HEAD or dirty files move, while explicit sandboxed still downgrades.
  if (input.dangerousAutostartEnabled && input.autostartSafetyTier === 'dangerous') {
    return {
      safetyTier: 'dangerous',
      requiresConfirmation: false,
      postRetireCheckoutPolicy: 'none',
    };
  }
  const priorTier = input.resumePendingRolloverSafetyTier ?? input.sessionSafetyTier;
  const rotatingDangerousSession =
    input.isRotate &&
    (input.rotateFromActive || input.resumePendingRolloverSafetyTier === 'dangerous') &&
    priorTier === 'dangerous';
  if (rotatingDangerousSession || input.autostartSafetyTier === 'dangerous') {
    const preserved = await input.checkReusableDangerousApproval();
    return {
      safetyTier: preserved ? 'dangerous' : 'sandboxed',
      requiresConfirmation: false,
      postRetireCheckoutPolicy: preserved ? 'fallback-sandboxed' : 'none',
    };
  }
  return {
    safetyTier: 'sandboxed',
    requiresConfirmation: false,
    postRetireCheckoutPolicy: 'none',
  };
}

/** Resolve Co-Pilot launch safety tier, confirmation obligation, and post-retire checkout check. */
export async function resolveCopilotStartSafetyTier(
  input: CopilotStartSafetyTierInput,
): Promise<CopilotStartSafetyTierResolution> {
  if (
    input.requestedSafetyTier === 'full-auto' ||
    (input.localAutostart && input.effectiveAutostartTier === 'full-auto')
  ) {
    throw new Error(FULL_AUTO_ERROR);
  }
  if (input.continuation) {
    if (input.sessionSafetyTier === 'full-auto') throw new Error(FULL_AUTO_ERROR);
    return {
      safetyTier: input.sessionSafetyTier,
      requiresConfirmation: false,
      postRetireCheckoutPolicy: 'none',
    };
  }
  if (input.isRotate && input.localAutostart) {
    // Automatic rollover never escalates a sandboxed session, and revalidates dangerous approval
    // against the effective target (including fallbacks) and fresh live checkout.
    const priorTier = input.resumePendingRolloverSafetyTier ?? input.sessionSafetyTier;
    if (priorTier !== 'dangerous') {
      return {
        safetyTier: 'sandboxed',
        requiresConfirmation: false,
        postRetireCheckoutPolicy: 'none',
      };
    }
    if (input.effectiveAutostartTier === 'dangerous') {
      return {
        safetyTier: 'dangerous',
        requiresConfirmation: false,
        postRetireCheckoutPolicy: input.dangerousAutostartEnabled ? 'none' : 'fallback-sandboxed',
      };
    }
    const preserved = await input.checkReusableDangerousApproval();
    return {
      safetyTier: preserved ? 'dangerous' : 'sandboxed',
      requiresConfirmation: false,
      postRetireCheckoutPolicy: preserved ? 'fallback-sandboxed' : 'none',
    };
  }
  if (input.localAutostart) {
    const tier = input.requestedSafetyTier ?? input.effectiveAutostartTier;
    if (tier === 'full-auto') throw new Error(FULL_AUTO_ERROR);
    return {
      safetyTier: tier,
      requiresConfirmation: false,
      postRetireCheckoutPolicy: 'none',
    };
  }
  return resolveManualStartSafetyTier(input);
}

/** Bootstrap and runtime state directories Co-Pilot may inspect in sandboxed ask mode. */
export function copilotSafeReadRoots(storeDir: string): string[] {
  const roots = [storeDir];
  const farmPaths = currentFarmPaths('gateway');
  if (storeDir === farmPaths.state.copilotRuntime && farmPaths.state.copilot !== storeDir) {
    roots.push(farmPaths.state.copilot);
  }
  return roots;
}
