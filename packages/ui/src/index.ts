import './chrome.css';

export * from './commands';
export * from './frame';
export type * from './host';

/**
 * Horizontal pixels of a `.ui-view` that the floating `.ui-rail` covers. Without one, of the whole stage.
 * Returns 0 when the rail is stacked under the view (phones) or absent.
 *
 * Cameras shift their principal point by half of this so "framed" content is centred in the
 * visible area rather than under the rail, e.g. `camera.setViewOffset(w, h, inset / 2, 0, w, h)`.
 */
export function railInset(stage: Element | null, view = stage): number {
  const rail = stage?.querySelector?.<HTMLElement>('.ui-rail');
  if (!rail || typeof getComputedStyle !== 'function') return 0;
  if (getComputedStyle(rail).position !== 'absolute') return 0;
  const right = view!.getBoundingClientRect().right;
  return Math.max(0, Math.round(right - rail.getBoundingClientRect().left));
}
