import { VoiceClipBubble } from './VoiceClipBubble';
import type { VoiceClipCells } from './VoiceClipCell';

/** Every undelivered recording, where there is no transcript to place them in. */
export function VoiceClipList({ clips, gatewayAllowed, onDiscard, onUse }: VoiceClipCells) {
  return clips.map((clip) => (
    <VoiceClipBubble
      key={clip.id}
      clip={clip}
      gatewayAllowed={gatewayAllowed}
      onDiscard={onDiscard}
      onUse={onUse}
    />
  ));
}
