import type { AppUpdateStatus } from '../../hooks/useAppUpdates';
import {
  type ConnectionHealthState,
  formatLastGatewayResponse,
} from '../../lib/connection-liveness';
import type { ConnectionState } from '../../lib/gateway-client';
import type { VoiceAsrModelStatus } from '../../lib/voice-copilot';
import type { WorkspaceAccess } from '../../lib/workspace-access';
import type { VoiceDictationEngine } from '../native-conversation/gateway-voice-dictation';

export type SettingsStatusTone = 'ok' | 'warn' | 'fail' | 'muted';

export interface GatewayHeroStatusInput {
  healthStatus: ConnectionHealthState;
  connectionStatus: ConnectionState;
  signedOut: boolean;
  workspaceAccess: WorkspaceAccess;
  hasActiveProfile: boolean;
  lastSuccessfulProbeAt: number | null;
  lastProbeLatencyMs: number | null;
  lastSyncError: string | null;
  now?: number;
}

export interface GatewayHeroSummary {
  label: 'Connected' | 'Reconnecting' | 'Offline' | 'Sign in needed';
  tone: SettingsStatusTone;
  pulsing: boolean;
  subtitle: string;
}

export interface ConnectionSetupHighlightInput {
  healthStatus: ConnectionHealthState;
  connectionStatus: ConnectionState;
  signedOut: boolean;
  workspaceAccess: WorkspaceAccess;
  profileCount: number;
  hasActiveProfile: boolean;
}

export interface ProfilesRowSummaryInput {
  profileCount: number;
  activeProfileName: string | null;
  signedOut: boolean;
  hasManualUrl: boolean;
}

export interface VoiceAsrRowSummaryInput {
  engine: VoiceDictationEngine;
  gatewayVoiceSttReady?: boolean;
  voiceModelName: string;
  voiceModelStatus: VoiceAsrModelStatus | null;
  voiceRuntimeAvailable: boolean | null;
  voiceRuntimePending: boolean;
}

export interface VoiceAsrRowSummary {
  label: string;
  tone: SettingsStatusTone;
}

export type DiagnosticsUpdateStatus = AppUpdateStatus | 'up-to-date';

export interface DiagnosticsRowSummaryInput {
  appVersion: string;
  updateStatus: DiagnosticsUpdateStatus;
}

function formatNormalizedVersion(appVersion: string): string {
  const trimmed = appVersion.trim();
  if (!trimmed) return 'v0.0.0';
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

/** For display: a drop too short to mention leaves the shown health healthy, so it reads as connected. */
export function readsAsConnected(
  input: Pick<GatewayHeroStatusInput, 'healthStatus' | 'connectionStatus'>,
): boolean {
  return input.connectionStatus === 'connected' || input.healthStatus === 'healthy';
}

export function shouldHighlightConnectionSetup(input: ConnectionSetupHighlightInput): boolean {
  if (input.signedOut) return true;
  if (input.workspaceAccess === 'none') return true;
  if (input.profileCount === 0 && !input.hasActiveProfile) return true;
  if (input.healthStatus === 'disconnected' && input.connectionStatus !== 'connected') {
    return true;
  }
  return false;
}

export function summarizeGatewayHeroStatus(input: GatewayHeroStatusInput): GatewayHeroSummary {
  if (input.signedOut) {
    return {
      label: 'Sign in needed',
      tone: 'warn',
      pulsing: false,
      subtitle: 'Signed out on this device. Sign in or pair a gateway to reconnect.',
    };
  }

  if (
    input.workspaceAccess === 'none' &&
    (!input.hasActiveProfile || input.healthStatus !== 'healthy')
  ) {
    return {
      label: 'Sign in needed',
      tone: input.lastSyncError ? 'fail' : 'warn',
      pulsing: false,
      subtitle:
        input.lastSyncError ??
        (input.hasActiveProfile
          ? 'Verify credentials or pair again to unlock workspace access.'
          : 'Pair from Command Center or add a gateway profile to get started.'),
    };
  }

  if (input.healthStatus === 'healthy') {
    const lastProven = formatLastGatewayResponse(input.lastSuccessfulProbeAt, input.now);
    const latencySuffix =
      input.lastProbeLatencyMs === null ? '' : ` · ${input.lastProbeLatencyMs}ms`;
    return {
      label: 'Connected',
      tone: 'ok',
      pulsing: true,
      subtitle: `Last proven ${lastProven.toLowerCase()}${latencySuffix}`,
    };
  }

  if (
    input.healthStatus === 'connecting' ||
    input.healthStatus === 'socket-up-not-proven' ||
    input.healthStatus === 'degraded' ||
    input.connectionStatus === 'connecting'
  ) {
    return {
      label: 'Reconnecting',
      tone: 'warn',
      pulsing: true,
      subtitle:
        input.lastSyncError ??
        (input.healthStatus === 'socket-up-not-proven'
          ? 'Socket open · verifying gateway liveness'
          : 'Re-establishing gateway connection'),
    };
  }

  return {
    label: 'Offline',
    tone: 'fail',
    pulsing: false,
    subtitle: input.lastSyncError ?? 'Gateway unreachable. Check network or switch profiles.',
  };
}

export function formatProfilesRowSummary(input: ProfilesRowSummaryInput): string {
  if (input.profileCount <= 0) {
    return input.hasManualUrl ? 'Manual URL' : 'No gateway configured';
  }
  if (input.signedOut) {
    return `${input.profileCount} saved · Signed out`;
  }
  if (input.activeProfileName) {
    return `${input.profileCount} saved · ${input.activeProfileName}`;
  }
  return `${input.profileCount} saved`;
}

export function summarizeVoiceAsrRow(input: VoiceAsrRowSummaryInput): VoiceAsrRowSummary {
  const gatewayReady = Boolean(input.gatewayVoiceSttReady);
  if (input.engine === 'gateway') {
    return gatewayReady
      ? { label: 'Gateway STT', tone: 'ok' }
      : { label: 'Gateway STT · unavailable', tone: 'warn' };
  }
  if (input.engine === 'auto' && gatewayReady) {
    return { label: 'Gateway STT', tone: 'ok' };
  }
  if (input.voiceRuntimePending) {
    return { label: 'Checking runtime…', tone: 'muted' };
  }
  if (input.voiceRuntimeAvailable === false) {
    return { label: 'Runtime unavailable', tone: 'fail' };
  }
  if (input.voiceModelStatus === 'ready') {
    return { label: `Ready · ${input.voiceModelName}`, tone: 'ok' };
  }
  if (input.voiceModelStatus === 'downloading') {
    return { label: 'Downloading…', tone: 'warn' };
  }
  if (input.voiceModelStatus === 'extracting') {
    return { label: 'Extracting…', tone: 'warn' };
  }
  return { label: 'Download needed', tone: 'warn' };
}

export function formatVoiceAsrRowSummary(input: VoiceAsrRowSummaryInput): string {
  return summarizeVoiceAsrRow(input).label;
}

export function formatDiagnosticsRowSummary(input: DiagnosticsRowSummaryInput): string {
  const version = formatNormalizedVersion(input.appVersion);
  if (input.updateStatus === 'downloaded') {
    return `${version} · Update ready`;
  }
  if (input.updateStatus === 'downloading') {
    return `${version} · Downloading update`;
  }
  if (input.updateStatus === 'checking') {
    return `${version} · Checking…`;
  }
  if (input.updateStatus === 'restarting') {
    return `${version} · Restarting…`;
  }
  if (input.updateStatus === 'error') {
    return `${version} · Update error`;
  }
  if (input.updateStatus === 'up-to-date') {
    return `${version} · Up to date`;
  }
  if (input.updateStatus === 'disabled') {
    return `${version} · OTA off`;
  }
  return version;
}
