'use client';

import { useLanguage } from '@/i18n/I18nProvider';

/** After a change in a history list whose save failed, or whose outcome is not known (admin-api lib/audit/settle.ts). */
export function FailedNote({ failed }: { failed: unknown }) {
  const { t } = useLanguage();
  return failed === true ? <span className="text-danger-fg" data-testid="history-failed"> ({t('auditLog.detailKeys.failed')})</span> : null;
}

/** The mark of a settings row, whose new value is JSON. */
export function failedInValue(newValue: string): boolean {
  try {
    return (JSON.parse(newValue) as { failed?: unknown } | null)?.failed === true;
  } catch {
    return false;
  }
}
