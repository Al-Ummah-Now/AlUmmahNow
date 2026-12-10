/** In JSDOM, textContent includes closed tooltip popovers alongside the visible label. */
export function textWithoutPopovers(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  copy.querySelectorAll('[popover]').forEach((popover) => popover.remove());
  return copy.textContent ?? '';
}
