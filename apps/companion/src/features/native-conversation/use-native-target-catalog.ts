import { useMemo } from 'react';

import { Methods, type NativeSessionCatalogResult } from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { getResourceNativeOwnerId } from '../../lib/resource-cache';

/** The runners and models a session's sheets choose from, read while one of them is open. */
export function useNativeTargetCatalog(enabled: boolean) {
  const nativeOwner = getResourceNativeOwnerId();
  const query = useMemo(
    () =>
      enabled && nativeOwner
        ? nativeObservationQuery<NativeSessionCatalogResult>(
            Methods.NATIVE_SESSION_CATALOG,
            {},
            nativeOwner,
          )
        : undefined,
    [enabled, nativeOwner],
  );
  return useResourceQuery(query);
}
