import type { useRouter } from 'expo-router';

import { type InteractiveCardTarget, resolveCompanionCardTarget } from '@farmslot/protocol';

import { noteSettingsLinkOpened } from '../settings/settings-link-store';

export function openCompanionCardTarget(
  router: Pick<ReturnType<typeof useRouter>, 'push'>,
  target: InteractiveCardTarget,
): void {
  const resolved = resolveCompanionCardTarget(target);
  switch (target.view) {
    case 'run':
      if (target.tab === 'evidence') {
        router.push({
          pathname: '/workspace/run/[runId]/evidence',
          params: { ...resolved.params, runId: target.runId },
        });
      } else if (target.tab === 'timeline') {
        router.push({
          pathname: '/workspace/run/[runId]/timeline',
          params: { ...resolved.params, runId: target.runId },
        });
      } else if (target.tab === 'diff') {
        router.push({
          pathname: '/workspace/run/[runId]/diff',
          params: { ...resolved.params, runId: target.runId },
        });
      } else {
        router.push({ pathname: '/run/[id]', params: { ...resolved.params, id: target.runId } });
      }
      return;
    case 'slot':
      if (target.tab === 'terminal') {
        router.push({ pathname: '/terminal/[slotId]', params: { slotId: target.slotId } });
      } else if (target.tab === 'diff') {
        router.push({
          pathname: '/workspace/slot/[slotId]/diff',
          params: { slotId: target.slotId },
        });
      } else {
        router.push({ pathname: '/slot/[id]', params: { id: target.slotId } });
      }
      return;
    case 'devices':
      router.push('/(tabs)/fleet');
      return;
    case 'pr':
      router.push({ pathname: '/(tabs)/prs', params: resolved.params });
      return;
    case 'backlog':
      if (target.itemId) {
        router.push({ pathname: '/backlog/[id]', params: { id: target.itemId } });
      } else {
        router.push('/(tabs)/backlog');
      }
      return;
    case 'settings':
      router.push({ pathname: '/(tabs)/settings', params: resolved.params });
      noteSettingsLinkOpened();
      return;
  }
}
