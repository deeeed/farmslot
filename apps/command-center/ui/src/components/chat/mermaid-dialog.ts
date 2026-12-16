// The Expand view of a chat Mermaid diagram: a modal over the page that zooms (buttons, wheel),
// pans (drag) and fits the diagram, and closes on Escape, the Close button or a backdrop click.

import type { SafeHtml } from '../../utils/safe-html.js';

const ZOOM_STEP = 1.25;
const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const FIT_MARGIN = 0.95;

/** The scale that fits a diagram in a viewport, within the bounds Zoom in and Zoom out keep. */
export const fitScale = (viewWidth: number, viewHeight: number, width: number, height: number) =>
  Math.min(
    MAX_SCALE,
    Math.max(MIN_SCALE, Math.min(viewWidth / width, viewHeight / height) * FIT_MARGIN),
  );

/** Opens `svg` (already sanitized) in a modal dialog; the dialog removes itself once closed. */
export function openMermaidDialog(svg: SafeHtml): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.className = 'cmm-dialog';
  dialog.setAttribute('aria-label', 'Mermaid diagram');
  const bar = document.createElement('div');
  bar.className = 'cmm-dialog-bar';
  const viewport = document.createElement('div');
  viewport.className = 'cmm-dialog-viewport';
  const stage = document.createElement('div');
  stage.className = 'cmm-dialog-stage';
  viewport.append(stage);
  dialog.append(bar, viewport);

  // DOMPurify serialized the SVG as HTML, so it parses back as HTML; scripts never run in a parse.
  const parsed = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
  const diagram = parsed ? document.importNode(parsed, true) : null;
  if (diagram) stage.append(diagram);
  const box = diagram?.viewBox.baseVal;
  const width = box?.width || diagram?.getBoundingClientRect().width || 1;
  const height = box?.height || diagram?.getBoundingClientRect().height || 1;
  if (diagram) {
    // Drawn at its own size; the stage transform does the zooming.
    diagram.removeAttribute('style');
    diagram.setAttribute('width', String(width));
    diagram.setAttribute('height', String(height));
  }

  let scale = 1;
  let x = 0;
  let y = 0;
  const apply = () => {
    stage.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  };
  const zoomAt = (factor: number, cx: number, cy: number) => {
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor));
    x = cx - ((cx - x) * next) / scale;
    y = cy - ((cy - y) * next) / scale;
    scale = next;
    apply();
  };
  const zoomCenter = (factor: number) =>
    zoomAt(factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
  const fit = () => {
    scale = fitScale(viewport.clientWidth, viewport.clientHeight, width, height);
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
