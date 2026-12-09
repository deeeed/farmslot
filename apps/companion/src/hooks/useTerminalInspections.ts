import { useCallback, useEffect, useRef } from 'react';

type PendingInspection = {
  resolve: (text: string) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function useTerminalInspections(
  sendMessage: (type: string, payload: unknown) => void,
  beforeInspect: () => void,
) {
  const inspectionId = useRef(0);
  const inspections = useRef(new Map<number, PendingInspection>());

  useEffect(
    () => () => {
      // A retired WebView has no buffer for its former owner to inspect.
      for (const pending of inspections.current.values()) {
        clearTimeout(pending.timer);
        pending.resolve('');
      }
      inspections.current.clear();
    },
    [],
  );

  const requestInspection = useCallback(() => {
    beforeInspect();
    return new Promise<string>((resolve, reject) => {
      const id = ++inspectionId.current;
      const timer = setTimeout(() => {
        inspections.current.delete(id);
        reject(new Error('The terminal buffer inspection timed out.'));
      }, 3000);
      inspections.current.set(id, { resolve, timer });
      sendMessage('inspect', id);
    });
  }, [beforeInspect, sendMessage]);

  const resolveInspection = useCallback((id: number, text: string) => {
    const pending = inspections.current.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    inspections.current.delete(id);
    pending.resolve(text);
  }, []);

  return { requestInspection, resolveInspection };
}
