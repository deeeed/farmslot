// CDP Input.dispatchMouseEvent sequences for `cdp.mjs click` gestures at an element's center.

/** `--drag <dx>` drags horizontally by dx px; `--double` double-clicks; otherwise one click. */
export function parsePointerGesture(flag, value) {
  if (flag === '--double') return { kind: 'double' };
  if (flag === '--drag' && Number.isFinite(Number(value)))
    return { kind: 'drag', dx: Number(value) };
  return undefined;
}

export function pointerGestureEvents({ x, y }, gesture) {
  const at = (type, px, extra = {}) => ({ type, x: px, y, button: 'left', ...extra });
  if (gesture?.kind === 'drag') {
    const steps = [0.25, 0.5, 0.75, 1].map((share) => x + gesture.dx * share);
    return [
      at('mousePressed', x, { clickCount: 1 }),
      ...steps.map((px) => at('mouseMoved', px, { buttons: 1 })),
      at('mouseReleased', x + gesture.dx, { clickCount: 1 }),
    ];
  }
  const clicks = gesture?.kind === 'double' ? [1, 2] : [1];
  return clicks.flatMap((clickCount) => [
    at('mousePressed', x, { clickCount }),
    at('mouseReleased', x, { clickCount }),
  ]);
}
