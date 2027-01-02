/** What the list and the case of women blurred both say: the name of a picture or video, and what people say about it. */
import { formatClock } from '@al-ummah/shared-types';
import type { Locale } from '@/i18n/config';
import { translateDynamic, type MessageKey, type Translator } from '@/i18n/translate';
import type { BlurCaseRow, BlurCaseView, BlurFileRow } from '@/lib/api/blur-women-types';
import { adminVideoTitle } from '@/lib/video-title';

type Named = BlurCaseRow | BlurFileRow | BlurCaseView;
const PICTURES = ['profile_avatar', 'profile_cover', 'channel_avatar', 'channel_cover', 'post_image', 'video_thumbnail'];

export function blurName(file: Named, t: Translator, locale: Locale): { name: string; parts: (string | null)[] } {
  if (file.kind === 'video') return { name: adminVideoTitle({ id: file.subject, title: file.title, titleLocalized: file.titleLocalized }, locale) ?? file.subject, parts: [t('blurWomen.video'), file.channelName] };
  return { name: translateDynamic(t, 'blurWomen.picture', PICTURES.includes(file.pictureKind ?? '') ? file.pictureKind! : 'other'), parts: [file.channelName ?? file.ownerName] };
}

/** One line for each thing that is said. `atMs`: the first place that somebody named */
export function saidLines({ kind, byOwner, show, blur, blurAtMs }: Pick<BlurCaseRow, 'kind' | 'byOwner' | 'show' | 'blur' | 'blurAtMs'>, t: Translator, locale: Locale): string[] {
  // Only the owner of a picture can say that there is no woman in it. About a video the owner is one of those who say it
  const owner = byOwner && show > 0;
  const others = kind === 'picture' ? 0 : show - (owner ? 1 : 0);
  return [
    owner && t(kind === 'picture' ? 'blurWomen.says.ownerPicture' : 'blurWomen.says.ownerVideo'),
    others > 0 && t('blurWomen.says.man', { count: others }),
    blur > 0 && (blurAtMs === null ? t('blurWomen.says.woman', { count: blur }) : t('blurWomen.says.womanAt', { count: blur, time: formatClock(locale, Math.floor(blurAtMs / 1000)) })),
  ].filter((line): line is string => !!line);
}

const REASONS = ['own', 'changed', 'too_late', 'too_large', 'past_end', 'nothing_to_correct', 'not_found', 'off', 'not_checked', 'senior_only'];
export const refusalKey = (reason: string | null): MessageKey => `blurWomen.errors.${REASONS.includes(reason ?? '') ? reason : 'failed'}` as MessageKey;
