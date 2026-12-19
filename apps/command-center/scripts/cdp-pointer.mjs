// CDP Input.dispatchMouseEvent sequences for `cdp.mjs click` gestures at an element's center.

/**
 * `--drag <dx>[,<dy>]` drags by dx (and dy) px; `--double` double-clicks; otherwise one click.
 */
export function parsePointerGesture(flag, value) {
  if (flag === '--double') return { kind: 'double' };
  if (flag !== '--drag' || typeof value !== 'string') return undefined;
  const [dx, dy = '0', extra] = value.split(',');
  if (extra !== undefined || dx === '' || !Number.isFinite(Number(dx))) return undefined;
  if (!Number.isFinite(Number(dy))) return undefined;
  return { kind: 'drag', dx: Number(dx), dy: Number(dy) };
}

export function pointerGestureEvents({ x, y }, gesture) {
  const at = (type, px, py, extra = {}) => ({ type, x: px, y: py, button: 'left', ...extra });
  if (gesture?.kind === 'drag') {
    const dy = gesture.dy ?? 0;
    const steps = [0.25, 0.5, 0.75, 1].map((share) => [x + gesture.dx * share, y + dy * share]);
    return [
      at('mousePressed', x, y, { clickCount: 1 }),
      ...steps.map(([px, py]) => at('mouseMoved', px, py, { buttons: 1 })),
      at('mouseReleased', x + gesture.dx, y + dy, { clickCount: 1 }),
    ];
  }
  const clicks = gesture?.kind === 'double' ? [1, 2] : [1];
  return clicks.flatMap((clickCount) => [
    at('mousePressed', x, y, { clickCount }),
    at('mouseReleased', x, y, { clickCount }),
  ]);
}

/**
 * Sends a gesture as real input. A drag that starts a native HTML5 drag is intercepted by Chrome
 * (`Input.dragIntercepted`) and replayed through `Input.dispatchDragEvent`, so `dragover`/`drop`
 * reach the page the way a hand-held mouse would deliver them.
 */
export async function dispatchPointerGesture(call, point, gesture, interceptedDrag) {
  const events = pointerGestureEvents(point, gesture);
  if (gesture?.kind === 'drag') await call('Input.setInterceptDrags', { enabled: true });
  try {
    let entered = false;
    for (const event of events) {
      const data = interceptedDrag();
      if (data && event.type !== 'mousePressed') {
        const at = { x: event.x, y: event.y, data };
        // Interception can first land on the release; establish the target before dropping.
        if (!entered) await call('Input.dispatchDragEvent', { type: 'dragEnter', ...at });
        await call('Input.dispatchDragEvent', { type: 'dragOver', ...at });
        if (event.type === 'mouseReleased')
          await call('Input.dispatchDragEvent', { type: 'drop', ...at });
        entered = true;
      }
      await call('Input.dispatchMouseEvent', event);
    }
  } finally {
    if (gesture?.kind === 'drag') await call('Input.setInterceptDrags', { enabled: false });
  }
}
