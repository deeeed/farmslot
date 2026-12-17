// The Expand view of a chat Mermaid diagram: a modal over the page that zooms (buttons, wheel),
// pans (drag) and fits the diagram, and closes on Escape, the Close button or a backdrop click.

/** A rendered diagram: an SVG image URL and its natural size. */
export type MermaidImage = { imageUrl: string; width: number; height: number };

const ZOOM_STEP = 1.25;
const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const FIT_MARGIN = 0.95;
export const ARROW_PAN_STEP_PX = 60;
export const ARROW_PAN_SHIFT_MULTIPLIER = 3;

/** Stage translation delta for arrow-key panning inside the Expand dialog, or null for other keys. */
export function arrowPanDelta(key: string, shiftKey = false): { dx: number; dy: number } | null {
  const step = ARROW_PAN_STEP_PX * (shiftKey ? ARROW_PAN_SHIFT_MULTIPLIER : 1);
  switch (key) {
    case 'ArrowLeft':
      return { dx: step, dy: 0 };
    case 'ArrowRight':
      return { dx: -step, dy: 0 };
    case 'ArrowUp':
      return { dx: 0, dy: step };
    case 'ArrowDown':
      return { dx: 0, dy: -step };
    default:
      return null;
  }
}

/** The scale that shows the whole diagram, up to the zoom-in bound; 1 for an unmeasured box. */
export const fitScale = (viewWidth: number, viewHeight: number, width: number, height: number) =>
  viewWidth > 0 && viewHeight > 0 && width > 0 && height > 0
    ? Math.min(MAX_SCALE, Math.min(viewWidth / width, viewHeight / height) * FIT_MARGIN)
    : 1;

/** Zoom out stops at the usual floor, or lower when Fit needed less to show a huge diagram. */
export const zoomFloor = (fitted: number) => Math.min(MIN_SCALE, fitted);

/** Opens `image` in a modal dialog; the dialog removes itself once closed. */
export function openMermaidDialog({ imageUrl, width, height }: MermaidImage): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.className = 'cmm-dialog';
  dialog.setAttribute('aria-label', 'Mermaid diagram');
  const bar = document.createElement('div');
  bar.className = 'cmm-dialog-bar';
  const viewport = document.createElement('div');
  viewport.className = 'cmm-dialog-viewport';
  const stage = document.createElement('div');
  stage.className = 'cmm-dialog-stage';
  // Drawn at its natural size as an image (no scripts, no network); the stage transform zooms it.
  const diagram = document.createElement('img');
  Object.assign(diagram, {
    src: imageUrl,
    width,
    height,
    draggable: false,
    alt: 'Mermaid diagram',
  });
  stage.append(diagram);
  viewport.append(stage);
  dialog.append(bar, viewport);

  let scale = 1;
  let floor = MIN_SCALE;
  let x = 0;
  let y = 0;
  const apply = () => {
    stage.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  };
  const zoomAt = (factor: number, cx: number, cy: number) => {
    const next = Math.min(MAX_SCALE, Math.max(floor, scale * factor));
    x = cx - ((cx - x) * next) / scale;
    y = cy - ((cy - y) * next) / scale;
    scale = next;
    apply();
  };
  const zoomCenter = (factor: number) =>
    zoomAt(factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
  const fit = () => {
    scale = fitScale(viewport.clientWidth, viewport.clientHeight, width, height);
    floor = zoomFloor(scale);
    x = (viewport.clientWidth - width * scale) / 2;
    y = (viewport.clientHeight - height * scale) / 2;
    apply();
  };

  const button = (action: string, label: string, onClick: () => void) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.dataset.mermaidDialogAction = action;
    element.textContent = label;
    element.addEventListener('click', onClick);
    return element;
  };
  bar.append(
    button('zoom-in', 'Zoom in', () => zoomCenter(ZOOM_STEP)),
    button('zoom-out', 'Zoom out', () => zoomCenter(1 / ZOOM_STEP)),
    button('fit', 'Fit', fit),
    button('close', 'Close', () => dialog.close()),
  );

  viewport.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoomAt(
        event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP,
        event.clientX - rect.left,
        event.clientY - rect.top,
      );
    },
    { passive: false },
  );
  let drag: { pointer: number; x: number; y: number } | undefined;
  viewport.addEventListener('pointerdown', (event) => {
    drag = { pointer: event.pointerId, x: event.clientX - x, y: event.clientY - y };
    viewport.setPointerCapture(event.pointerId);
  });
  viewport.addEventListener('pointermove', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    x = event.clientX - drag.x;
    y = event.clientY - drag.y;
    apply();
  });
  const endDrag = () => {
    drag = undefined;
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  dialog.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const delta = arrowPanDelta(event.key, event.shiftKey);
    if (!delta) return;
    event.preventDefault();
    x += delta.dx;
    y += delta.dy;
    apply();
  });
  // A click on the backdrop (outside the dialog box) closes it.
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());

  document.body.append(dialog);
  dialog.showModal();
  fit();
  return dialog;
}
