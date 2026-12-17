/** Keep focus in view without scrolling the surrounding page or its panel. */
export function revealHorizontally(viewport: HTMLElement, item: HTMLElement, covered = 0, margin?: number): number {
  const rail = viewport.getBoundingClientRect();
  const box = item.getBoundingClientRect();
  const padding = margin ?? (viewport.firstElementChild
    ? Number.parseFloat(getComputedStyle(viewport.firstElementChild).paddingInlineStart) || 0 : 0);
  const width = rail.width - (viewport.offsetWidth - viewport.clientWidth);
  const origin = rail.left + viewport.clientLeft;
  const inset = Math.min(padding, Math.max(0, (width - covered - box.width) / 2));
  const left = box.left - origin - covered - inset;
  const right = box.right - origin - width + inset;
  const shift = left < 0 ? left : Math.max(0, right);
  if (shift) viewport.scrollLeft += shift;
  return viewport.scrollLeft;
}
