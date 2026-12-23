import type {
  InteractiveCardTarget,
  InteractiveMediaItem,
  NativeSessionInfo,
  NativeSessionTargetParams,
  QuickAskContext,
} from '@farmslot/protocol';

import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import type { SlotLiveScreenshotBridge } from '../slot-workspace/use-slot-live-screenshot';

import type { RecentRecipeFrame } from './live-capture-sources-model';
import type { useNativeConversationController } from './use-native-conversation-controller';

export type NativeConversationController = ReturnType<typeof useNativeConversationController>;

export type NativeConversationScreenProps = NativeConversationController & {
  details?: {
    info: import('./components/NativeHeaderIdentity').NativeHeaderIdentityInfo;
    onClose: () => void;
    onOpenConnection: () => void;
  };
  selected: boolean;
  embedded?: boolean;
  transparentBackground?: boolean;
  disableKeyboardAvoiding?: boolean;
  bottomSafeArea?: boolean;
  keyboardVerticalOffset?: number;
  voiceTriggerSeq?: number;
  hideRunProgressStrip?: boolean;
  copilotNativeSession?: NativeSessionTargetParams;
  copilotIdentityPending?: boolean;
  /** Persona label for the Co-Pilot badge (`copilotDisplayName`). */
  copilotLabel?: string;
  onOpenCopilot?: () => void;
  onSelect: (session: NativeSessionInfo) => void;
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
  onOpenVoiceSettings?: () => void;
  quickAskContext?: QuickAskContext;
  hideQuickAsks?: boolean;
  onOpenQuickAsksSettings?: () => void;
  onNewSessionHere?: () => void;
  /** The caller's sessions, which name this one's parent and child lanes; absent until read. */
  sessionInventory?: readonly NativeSessionInfo[];
  /** Opens the session a rollover started; absent where this one cannot be rolled over. */
  onRolledOver?: (successor: NativeSessionInfo) => void;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  recentRecipeFrames?: readonly RecentRecipeFrame[];
  onOpenSlotEvidence?: () => void;
  watched?: boolean;
  onToggleWatch?: () => void;
};
