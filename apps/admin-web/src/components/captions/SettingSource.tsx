'use client';

import Link from '@/components/AppLink';
import type { CaptionSettingSource } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { settingHref } from '@/components/settings';

/**
 * Where a setting's value comes from, beside the field: the code default, the admin who set it
 * and when, the old settings file, the Features page switch, or the environment (read-only).
 */
export function SettingSource({ source, testId, defaultValue }: { source: CaptionSettingSource | undefined; testId?: string; defaultValue?: React.ReactNode }) {
  const { t } = useLanguage();
  const s = source ?? { kind: 'default' as const };
  let body: React.ReactNode;
  switch (s.kind) {
    case 'admin':
      body = s.by
        ? fillNodes(t('captionSettings.sourceAdmin'), { actor: <UserName id={s.by} showEmail={false} />, date: <LocalTime value={s.at} withTime /> })
        : fillNodes(t('captionSettings.sourceAdminUnknown'), { date: <LocalTime value={s.at} withTime /> });
      break;
    case 'legacy':
      body = s.at ? fillNodes(t('captionSettings.sourceLegacyAt'), { date: <LocalTime value={s.at} withTime /> }) : t('captionSettings.sourceLegacy');
      break;
    case 'feature':
      body = (
        <Link href={settingHref({ route: '/features', anchor: s.key })} className="underline underline-offset-2 hover:no-underline">
          {t('captionSettings.sourceFeature')}
        </Link>
      );
      break;
    case 'environment':
      body = fillNodes(t('captionSettings.sourceEnvironment'), { name: <code dir="ltr">{s.name}</code> });
      break;
    default:
      body = defaultValue !== undefined ? fillNodes(t('captionSettings.sourceDefaultValue'), { value: defaultValue }) : t('captionSettings.sourceDefault');
  }
  return (
    <span className="mt-1 block text-xs text-fg-muted" data-testid={testId} data-source={s.kind}>
      {body}
    </span>
  );
}
