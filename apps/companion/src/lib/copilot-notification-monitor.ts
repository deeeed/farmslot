export {
  type CopilotAlertEvent as CompanionCopilotAlert,
  CopilotConversationAlertTracker as CompanionCopilotAlertTracker,
  type CopilotConversationSnapshotInput as CompanionCopilotSnapshotInput,
} from '@farmslot/protocol';

export function shouldNotifyCopilotForAppContext(input: {
  appState: string;
  pathname: string;
}): boolean {
  if (input.appState !== 'active') return true;
  return !input.pathname.includes('/copilot');
}
