import { createContext, useContext } from 'react';

/** Slides the enclosing sheet out, then runs the handler. */
export type SheetDismiss = (afterExit: () => void) => void;

export const BottomSheetDismissContext = createContext<SheetDismiss | null>(null);

/** Wraps a close handler so it runs after the enclosing sheet has slid out. */
export function useSheetCloseHandler(onClose: () => void): () => void {
  const dismiss = useContext(BottomSheetDismissContext);
  return dismiss ? () => dismiss(onClose) : onClose;
}
