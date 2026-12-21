import React, { createContext, useContext } from 'react';

/**
 * The feedback outlet a native modal renders inside its own window. Injected by the root layout,
 * so the sheet primitive does not import the confirmation sheet built on top of it.
 */
export const ModalFeedbackContext = createContext<React.ComponentType | null>(null);

/** Mount inside every native `<Modal>` window's gesture root so toasts and confirmations draw above it. */
export function ModalFeedbackSlot() {
  const Outlet = useContext(ModalFeedbackContext);
  return Outlet ? <Outlet /> : null;
}
