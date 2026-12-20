import type { AcpAdapterConfig } from './acp.js';
import { defaultAllowedTranscriptRoots } from './acp-transcript-file.js';
import type { NativeAdapterOptions } from './types.js';

/** How the runner signs in and where it keeps child transcripts, in or out of a blind capsule. */
export function acpRunnerAccess(
  config: Pick<AcpAdapterConfig, 'authMethod' | 'sandboxedAuthMethod' | 'allowedTranscriptRoots'>,
  options: NativeAdapterOptions,
) {
  const trialHome = options.processSandbox?.runnerHome;
  return {
    login: (trialHome && config.sandboxedAuthMethod) || config.authMethod,
    transcriptRoots:
      config.allowedTranscriptRoots ??
      (trialHome ? [trialHome] : defaultAllowedTranscriptRoots({ env: options.env })),
  };
}
