import { Redirect, useRoute } from 'expo-router';

import { useStoredStack } from '../hooks/useStoredStack';
import { useStartupRunRedirect } from '../lib/use-startup-run-destination';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';
import { workspaceHome } from '../lib/workspace-access';
import { useConnectionStore } from '../store/connection';

export default function Index() {
  const access = useWorkspaceRenderAccess();
  const status = useConnectionStore((state) => state.status);
  const client = useConnectionStore((state) => state.client);
  const initializing = useConnectionStore((state) => state.initializing);
  const { key } = useRoute();
  const stored = useStoredStack((state) => state.routes.some((route) => route.key === key));
  const handlingStartup = useStartupRunRedirect(access, stored);
  if (handlingStartup || !stored) return null;
  if (!client || initializing || (status === 'connecting' && access === 'none')) return null;
  return <Redirect href={workspaceHome(access)} />;
}
