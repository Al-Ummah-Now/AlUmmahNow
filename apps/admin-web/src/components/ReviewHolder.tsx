import type { Translator } from '@/i18n/translate';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';

/** "Being reviewed by Amina until 10:32 AM EST." */
export function ReviewHolder({ t, name, until }: { t: Translator; name: string | null; until: string }) {
  return <>{fillNodes(name ? t('review.heldBy') : t('review.heldBySomeone'), { ...(name ? { name } : {}), time: <LocalTime value={until} timeOnly /> })}</>;
}
