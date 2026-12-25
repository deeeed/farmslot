import { lazy, type ReactNode, Suspense, useState } from 'react';
import { Linking } from 'react-native';

import {
  type DropItem,
  resolveSessionWorkLinkDrops,
  type SessionWorkLinkItem,
} from '@farmslot/protocol';

/** The drop list loads with the first linked drop, and gives linked drops their names. */
const NativeLinkedWorkRows = lazy(() =>
  import('./NativeLinkedWorkRows').then(({ NativeLinkedWorkRows: rows }) => ({ default: rows })),
);

/** Renders links, with short ids for drops until the farm's drop list has their names. */
export function LinkedWork({
  items,
  children,
}: {
  items: readonly SessionWorkLinkItem[];
  children: (items: readonly SessionWorkLinkItem[], drops?: readonly DropItem[]) => ReactNode;
}) {
  if (!items.some(({ kind }) => kind === 'drop')) return children(items);
  return (
    <Suspense fallback={children(items)}>
      <NativeLinkedWorkRows>
        {(drops) => children(resolveSessionWorkLinkDrops(items, drops), drops)}
      </NativeLinkedWorkRows>
    </Suspense>
  );
}

/** Opens a link on the web, or a drop in this app once the sheet is told to close. */
export function useOpenLinkedWork(onClose: () => void) {
  const [error, setError] = useState('');
  const open = ({ id, url }: SessionWorkLinkItem) => {
    const opening = url
      ? Linking.openURL(url)
      : import('expo-router').then(({ router }) => {
          onClose();
          router.push({ pathname: '/drops', params: { drop: id } });
        });
    opening.catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  return { open, error };
}
