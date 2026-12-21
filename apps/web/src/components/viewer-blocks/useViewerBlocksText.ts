'use client';

import { type ViewerBlocksTranslations } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { viewerBlocksTranslations } from '@/lib/brand';

/** The viewer-blocks copy (wiki AUN-VIEWER-BLOCKS): the page's translations, else the built-in en/ar. */
export function useViewerBlocksText(): ViewerBlocksTranslations {
  const { t, lang } = useLanguage();
  return (t as { viewerBlocks?: ViewerBlocksTranslations }).viewerBlocks ?? viewerBlocksTranslations(lang);
}
