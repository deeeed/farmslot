import { createContext, type ReactNode, useContext, useState } from 'react';

interface SlotWorkspaceHeaderContextValue {
  insideTabs: boolean;
  headerRight: ReactNode;
  setHeaderRight: (node: ReactNode) => void;
}

const SlotWorkspaceTabsContext = createContext<SlotWorkspaceHeaderContextValue>({
  insideTabs: false,
  headerRight: null,
  setHeaderRight: () => undefined,
});

export function SlotWorkspaceTabsProvider({ children }: { children: ReactNode }) {
  const [headerRight, setHeaderRight] = useState<ReactNode>(null);
  return (
    <SlotWorkspaceTabsContext.Provider value={{ insideTabs: true, headerRight, setHeaderRight }}>
      {children}
    </SlotWorkspaceTabsContext.Provider>
  );
}

export function useSlotWorkspaceTabs(): boolean {
  return useContext(SlotWorkspaceTabsContext).insideTabs;
}

export function useSlotWorkspaceHeaderRight(): ReactNode {
  return useContext(SlotWorkspaceTabsContext).headerRight;
}

export function useSetSlotWorkspaceHeaderRight(): (node: ReactNode) => void {
  return useContext(SlotWorkspaceTabsContext).setHeaderRight;
}
