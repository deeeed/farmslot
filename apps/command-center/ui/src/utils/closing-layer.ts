// The close key asks a layer to close by sending it Escape. Listeners on the document and window
// hear every Escape, so they check here whether this one is for another layer.
let closingLayer = false;

/** True while the close key sends one layer its Escape. The page under it must not act on it. */
export function isClosingLayer(): boolean {
  return closingLayer;
}

/** Whether this key press closes a layer outside `element`. Never true for one the operator made. */
export function closesAnotherLayer(event: Event, element: EventTarget): boolean {
  return closingLayer && !event.composedPath().includes(element);
}

export function whileClosingLayer(close: () => void): void {
  closingLayer = true;
  try {
    close();
  } finally {
    closingLayer = false;
  }
}
