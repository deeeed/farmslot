import {
  type NativeSessionWorkLinksRemoval,
  resolveSessionWorkLinkDrops,
  type SessionWorkLinkItem,
} from '@farmslot/protocol';

import { useDrops } from '../../clipboard/use-clips';

import { NativeLinkRow } from './NativeLinkRow';

/** Linked-work rows with drops resolved against the farm's drop list for label, kind and age. */
export function NativeLinkedWorkRows({
  rows,
  busy,
  onOpen,
  onRemove,
}: {
  rows: SessionWorkLinkItem[];
  busy: boolean;
  onOpen: (row: SessionWorkLinkItem) => void;
  onRemove: (remove: NativeSessionWorkLinksRemoval) => void;
}) {
  const drops = useDrops();
  return resolveSessionWorkLinkDrops(rows, drops.data?.drops).map((row) => (
    <NativeLinkRow
      key={`${row.kind}:${row.id}`}
      row={row}
      busy={busy}
      onOpen={onOpen}
      onRemove={onRemove}
    />
  ));
}
