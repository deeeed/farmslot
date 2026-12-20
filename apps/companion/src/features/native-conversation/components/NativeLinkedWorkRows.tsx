import type { ReactNode } from 'react';

import type { DropItem } from '@farmslot/protocol';

import { useDrops } from '../../clipboard/use-clips';

/** Reads the farm's drop list for the linked-work rows; its store imports load with this file. */
export function NativeLinkedWorkRows({
  children,
}: {
  children: (drops: readonly DropItem[] | undefined) => ReactNode;
}) {
  return children(useDrops().data?.drops);
}
