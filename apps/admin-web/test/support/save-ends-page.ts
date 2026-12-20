/**
 * Owner rule (2026-12-20): "ON ALL PAGES, IF YOU HAVE SAVE UNDER A SECTION THEN THAT IS THE END OF THAT PAGE." A page
 * has at most one Save, and nothing renders below it. Pages mark the row that holds their Save (and the actions that
 * sit beside it, such as Test key or Remove) with `data-save-bar`; this check reads a rendered page and lists what
 * comes after that row: any text or control outside it. The save's own outcome (a `role="status"`/`role="alert"` or
 * `aria-live` region, "Saved." or its error) may follow, and so may closed tooltip popovers and hidden elements.
 */

const INTERACTIVE = 'a[href], button, input, select, textarea, [tabindex]';
const ALLOWED_AFTER = '[role="status"], [role="alert"], [aria-live], [popover], [hidden], [aria-hidden="true"], [data-testid="tip-pop"]';

/** What breaks the rule on this page, one line each; empty when it ends at its Save (or has no Save) */
export function saveEndsPageProblems(root: Element): string[] {
  const bars = [...root.querySelectorAll('[data-save-bar]')];
  if (bars.length === 0) return [];
  const problems: string[] = [];
  if (bars.length > 1) problems.push(`${bars.length} Save rows; a page has one`);
  const bar = bars[0]!;
  const doc = root.ownerDocument!;
  const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
  const after = (node: Node) => (bar.compareDocumentPosition(node) & FOLLOWING) !== 0 && !bar.contains(node);
  const allowed = (el: Element | null) => !!el?.closest(ALLOWED_AFTER);
  const describe = (el: Element) => `<${el.tagName.toLowerCase()}${el.getAttribute('data-testid') ? ` data-testid="${el.getAttribute('data-testid')}"` : ''}>`;

  for (const el of root.querySelectorAll(INTERACTIVE)) {
    if (after(el) && !allowed(el)) problems.push(`control after Save: ${describe(el)}`);
  }
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.trim();
    if (!text || !after(node) || allowed(node.parentElement)) continue;
    problems.push(`text after Save: "${text.slice(0, 60)}" in ${describe(node.parentElement!)}`);
  }
  return problems;
}
