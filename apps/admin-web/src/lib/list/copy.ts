/**
 * Copying a value from an admin table cell (owner 2026-12-20: "copy on every column"): the full
 * value goes to the clipboard, never the short form on screen, and "Copied" shows in one shared
 * toast that is also a polite live region, so a screen reader hears it.
 *
 * Browser-only. The clipboard API needs a secure context; elsewhere (a local http host, an old
 * browser) the hidden-textarea fallback copies instead.
 */

/** Copies `text`; false when neither the clipboard API nor the fallback could. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused (no permission, not a secure context): the fallback below may still work
  }
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

export const COPIED_TOAST_ID = 'aun-copied-toast';
export const COPIED_TOAST_MS = 1800;

// tenant-safe: runs in the browser, for the one toast on the page
let hideTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Shows the shared "Copied" toast (one element for the page, made on first use): bottom centre,
 * above any dialog, gone after COPIED_TOAST_MS. `tone` 'error' shows a failure the same way.
 */
export function showCopiedToast(message: string, tone: 'ok' | 'error' = 'ok'): void {
  if (typeof document === 'undefined') return;
  let toast = document.getElementById(COPIED_TOAST_ID);
  if (!toast) {
    toast = document.createElement('div');
    toast.id = COPIED_TOAST_ID;
    toast.className = 'aun-copied-toast shadow-lg';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    toast.setAttribute('data-testid', 'copied-toast');
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.dataset.open = '';
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (toast) delete toast.dataset.open;
    hideTimer = null;
  }, COPIED_TOAST_MS);
}
