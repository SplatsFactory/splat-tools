/** A small panel under a button in the bar. Closes on Escape and on a click outside. */
export function popover(opener: HTMLButtonElement, className: string, label: string, side: 'left' | 'right', paint: () => void) {
  const element = document.createElement('div');
  element.className = `hub-pop ${className}`;
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-label', label);
  element.hidden = true;
  document.body.append(element);

  const toggle = (open = element.hidden) => {
    if (open) {
      paint();
      const box = opener.getBoundingClientRect();
      element.style.top = `${box.bottom + 6}px`;
      element.style[side] = `${Math.max(8, side === 'left' ? box.left : innerWidth - box.right)}px`;
    }
    element.hidden = !open;
    opener.setAttribute('aria-expanded', String(open));
  };
  document.addEventListener('pointerdown', (e) => {
    const at = e.target as Node;
    // The view stays in reach while the splat is set straight.
    if (!element.hidden && !element.contains(at) && !opener.contains(at) && !(at as Element).closest?.('.ui-view')) toggle(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || element.hidden) return;
    toggle(false);
    opener.focus();
  });
  return { element, toggle };
}
