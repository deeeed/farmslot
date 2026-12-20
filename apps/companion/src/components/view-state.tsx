import {
  type Href,
  type NativeStackNavigationProp,
  useIsFocused,
  useLocalSearchParams,
  useNavigation,
  useRouter,
  useSegments,
} from 'expo-router';
import {
  type ComponentType,
  createContext,
  type PropsWithChildren,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { Platform } from 'react-native';

import {
  createViewStateContext,
  mergeViewStateParams,
  viewListField,
  type ViewStateContext,
  type ViewStateField,
  type ViewStateHistory,
  viewStateRoutePatch,
  viewStateSearchParams,
  viewToggleField,
} from '@farmslot/protocol';

import { bindViewStateFilters } from './view-state-filters';

const ViewState = createContext<ViewStateContext | undefined>(undefined);
const globalProjectField = viewListField('projects', [], 'csv');
const globalMachineField = viewListField('machines', [], 'csv');

function globalFilterKey(params: URLSearchParams): string {
  return `${globalProjectField.read(params).join(',')}\0${globalMachineField.read(params).join(',')}`;
}

function sameViewChoiceValue<T>(previous: T, next: T): boolean {
  if (Object.is(previous, next)) return true;
  if (Array.isArray(previous) && Array.isArray(next)) {
    return (
      previous.length === next.length &&
      previous.every((item, index) => Object.is(item, next[index]))
    );
  }
  if (
    previous !== null &&
    next !== null &&
    typeof previous === 'object' &&
    typeof next === 'object'
  ) {
    const prevRecord = previous as Record<string, unknown>;
    const nextRecord = next as Record<string, unknown>;
    const prevKeys = Object.keys(prevRecord);
    const nextKeys = Object.keys(nextRecord);
    return (
      prevKeys.length === nextKeys.length &&
      prevKeys.every(
        (key) =>
          Object.prototype.hasOwnProperty.call(nextRecord, key) &&
          Object.is(prevRecord[key], nextRecord[key]),
      )
    );
  }
  return false;
}

/** Each screen owns one local route context, shared by all of its display controls. */
export function ViewStateProvider({ children }: PropsWithChildren) {
  const params = useLocalSearchParams();
  const focused = useIsFocused();
  const stopFilters = useRef<(() => void) | undefined>(undefined);
  const segments = useSegments();
  const router = useRouter();
  const navigation =
    useNavigation<
      Pick<
        NativeStackNavigationProp<Record<string, Record<string, string | string[] | undefined>>>,
        'setParams'
      >
    >();
  const incoming = viewStateSearchParams(params);
  const source = incoming.toString();
  const incomingGlobalKey = globalFilterKey(incoming);
  const current = useRef({ source, params: incoming });
  const lastNotifiedSource = useRef(source);
  const listeners = useRef(new Set<() => void>());
  const routePattern = useRef(`/${segments.join('/')}`);
  routePattern.current = `/${segments.join('/')}`;
  const lastObservedGlobalKey = useRef<string | null>(null);
  const lastWrittenGlobalKey = useRef<string | null>(null);
  const pendingInboundGlobal = useRef(true);
  if (lastObservedGlobalKey.current !== incomingGlobalKey) {
    lastObservedGlobalKey.current = incomingGlobalKey;
    if (incomingGlobalKey !== lastWrittenGlobalKey.current) {
      pendingInboundGlobal.current = true;
    }
  }
  if (current.current.source !== source) current.current = { source, params: incoming };
  // Stable context identity prevents every card/control on the screen from re-rendering when
  // one unrelated query parameter changes; field hooks subscribe individually via useSyncExternalStore.
  const state = useMemo(
    () =>
      createViewStateContext({
        read: () => new URLSearchParams(current.current.params),
        write(next, history) {
          const patch = viewStateRoutePatch(current.current.params, next);
          const nextSource = next.toString();
          current.current = { source: nextSource, params: next };
          lastNotifiedSource.current = nextSource;
          lastWrittenGlobalKey.current = globalFilterKey(next);
          // Native Back returns to the screen with its selected options. Web choices
          // also get browser history entries; typing replaces the current entry.
          if (Platform.OS === 'web' && history === 'push')
            router.push({
              pathname: routePattern.current,
              params: viewStateRoutePatch(new URLSearchParams(), next),
            });
          else navigation.setParams(patch);
          for (const listener of listeners.current) listener();
        },
        subscribe(listener) {
          listeners.current.add(listener);
          return () => listeners.current.delete(listener);
        },
      }),
    [router, navigation],
  );
  useLayoutEffect(() => {
    // Reconcile inbound route params with the global filter store BEFORE notifying listeners,
    // so a previously bound filter listener cannot overwrite active store filters with empty params.
    if (focused) {
      stopFilters.current?.();
      const globalSync = pendingInboundGlobal.current ? 'inbound' : 'focus';
      pendingInboundGlobal.current = false;
      stopFilters.current = bindViewStateFilters(state, { globalSync });
    }
    if (lastNotifiedSource.current === current.current.source) return;
    lastNotifiedSource.current = current.current.source;
    for (const listener of listeners.current) listener();
  }, [focused, state, incomingGlobalKey, source]);
  useEffect(() => () => stopFilters.current?.(), []);
  return <ViewState.Provider value={state}>{children}</ViewState.Provider>;
}

/**
 * In-memory ViewStateProvider for root-level overlays/modals rendered outside a route screen
 * (no navigator params or global filter bindings).
 */
export function LocalViewStateProvider({ children }: PropsWithChildren) {
  const current = useRef(new URLSearchParams());
  const listeners = useRef(new Set<() => void>());
  const state = useMemo(
    () =>
      createViewStateContext({
        read: () => new URLSearchParams(current.current),
        write(next) {
          current.current = next;
          for (const listener of listeners.current) listener();
        },
        subscribe(listener) {
          listeners.current.add(listener);
          return () => listeners.current.delete(listener);
        },
      }),
    [],
  );
  return <ViewState.Provider value={state}>{children}</ViewState.Provider>;
}

export function useViewState(): ViewStateContext {
  const state = useContext(ViewState);
  if (!state) throw new Error('Display choices need their screen ViewStateProvider');
  useSyncExternalStore(state.subscribe, state.snapshot, state.snapshot);
  return state;
}

/** Writes several display choices as one change, so Back undoes them together. */
export function useViewUpdate(): ViewStateContext['update'] {
  const state = useContext(ViewState);
  if (!state) throw new Error('Display choices need their screen ViewStateProvider');
  return state.update;
}

/** Route files stay thin while the provider sits inside their local Expo route scope. */
export function withViewState<P extends object>(Screen: ComponentType<P>): ComponentType<P> {
  return function ViewStateScreen(props: P) {
    return (
      <ViewStateProvider>
        <Screen {...props} />
      </ViewStateProvider>
    );
  };
}

export function useViewChoice<T>(
  field: ViewStateField<T>,
  history: ViewStateHistory = 'push',
): readonly [T, (value: SetStateAction<T>) => void] {
  const state = useContext(ViewState);
  if (!state) throw new Error('Display choices need their screen ViewStateProvider');
  const fieldRef = useRef(field);
  fieldRef.current = field;
  const cachedRef = useRef<{ initialized: boolean; value: T }>({
    initialized: false,
    value: undefined as T,
  });
  const getSnapshot = useCallback((): T => {
    const next = state.get(fieldRef.current);
    if (cachedRef.current.initialized && sameViewChoiceValue(cachedRef.current.value, next)) {
      return cachedRef.current.value;
    }
    cachedRef.current = { initialized: true, value: next };
    return next;
  }, [state]);
  const value = useSyncExternalStore(state.subscribe, getSnapshot, getSnapshot);
  const set = useCallback(
    (next: SetStateAction<T>) => {
      const activeField = fieldRef.current;
      state.set(
        activeField,
        typeof next === 'function' ? (next as (current: T) => T)(state.get(activeField)) : next,
        history,
      );
    },
    [state, history],
  );
  return [value, set];
}
export function useViewToggle(id: string, defaultValue = false) {
  return useViewChoice(viewToggleField('panels', id, defaultValue));
}

/** The headless tab navigator rebuilds destinations from these hrefs after param changes. */
export function viewStateHref(
  href: Href,
  params: Readonly<Record<string, string | readonly string[] | undefined>>,
): Href {
  return typeof href === 'object'
    ? { ...href, params: mergeViewStateParams(params, href.params ?? {}) }
    : href;
}
