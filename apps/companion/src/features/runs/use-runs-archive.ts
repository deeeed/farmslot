import { useCallback, useRef, useState } from 'react';

import type { RunListRow } from '@farmslot/protocol';

import { currentFarmConnection } from '../../lib/connection-authority';
import { showConfirm } from '../../lib/feedback';
import type { GatewayClient } from '../../lib/gateway-client';
import { archiveCompanionRun, runArchiveConfirmationCopy } from '../../lib/run-archive';
import { retryNativeRuns } from '../../lib/run-collections';

export interface RunsArchiveState {
  archivingRunId: string | null;
  archiveError: string | null;
  dismissArchiveError: () => void;
  confirmArchiveRun: (run: RunListRow) => void;
}

export function useRunsArchive(client: GatewayClient | null): RunsArchiveState {
  const [archivingRunId, setArchivingRunId] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const isArchivingRef = useRef(false);

  const dismissArchiveError = useCallback(() => {
    setArchiveError(null);
  }, []);

  const archiveRun = useCallback(
    async (run: RunListRow) => {
      if (!client || isArchivingRef.current) return;
      const isCurrent = currentFarmConnection(client);
      if (!isCurrent()) return;
      isArchivingRef.current = true;
      setArchivingRunId(run.id);
      setArchiveError(null);
      try {
        await archiveCompanionRun(client, run.id);
        if (!isCurrent()) return;
        void retryNativeRuns().catch((refreshError: unknown) => {
          // Best-effort refresh: archiving already succeeded on the gateway and the store re-syncs automatically.
          console.warn('[runs] Failed to refresh runs after archive:', refreshError);
        });
      } catch (err: unknown) {
        if (isCurrent()) {
          const message = err instanceof Error ? err.message : String(err);
          setArchiveError(`Failed to archive ${run.ticketOrPr}: ${message}`);
        }
      } finally {
        isArchivingRef.current = false;
        if (isCurrent()) setArchivingRunId(null);
      }
    },
    [client],
  );

  const confirmArchiveRun = useCallback(
    (run: RunListRow) => {
      if (isArchivingRef.current) return;
      const copy = runArchiveConfirmationCopy(run);
      showConfirm(copy.title, copy.message, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Archive',
          style: 'destructive',
          onPress: () => void archiveRun(run),
        },
      ]);
    },
    [archiveRun],
  );

  return {
    archivingRunId,
    archiveError,
    dismissArchiveError,
    confirmArchiveRun,
  };
}
