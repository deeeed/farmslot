import { createContext, useContext } from 'react';

import type { VoiceClip } from '../voice-clip';

import { VoiceClipBubble } from './VoiceClipBubble';

export interface VoiceClipCells {
  clips: readonly VoiceClip[];
  gatewayAllowed: boolean;
  onDiscard: (clipId: string) => void;
  onUse?: (clipId: string) => void;
}

const VoiceClipCellsContext = createContext<VoiceClipCells | null>(null);

export const VoiceClipCellsProvider = VoiceClipCellsContext.Provider;

/** A transcript row. It reads its clip here, so a new stage redraws no other row. */
export function VoiceClipCell({ clipId }: { clipId: string }) {
  const cells = useContext(VoiceClipCellsContext);
  const clip = cells?.clips.find((item) => item.id === clipId);
  if (!cells || !clip) return null;
  return (
    <VoiceClipBubble
      clip={clip}
      gatewayAllowed={cells.gatewayAllowed}
      onDiscard={cells.onDiscard}
    />
  );
}
