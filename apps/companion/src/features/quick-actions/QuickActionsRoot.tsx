import { usePathname } from 'expo-router';

import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { setupHidesQuickActions } from '../onboarding/onboarding-model';

import { FloatingQuickActions } from './FloatingQuickActions';
import { useQuickActions } from './quick-actions-context';

export function QuickActionsRoot() {
  const { activeOutlet } = useQuickActions();
  const pathname = usePathname();
  const access = useWorkspaceRenderAccess();
  if (activeOutlet || setupHidesQuickActions(pathname, access)) return null;
  return <FloatingQuickActions />;
}
