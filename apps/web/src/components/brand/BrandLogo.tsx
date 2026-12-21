/**
 * The lantern mark. The header shows it above the fold on every page (Header/HeaderParts.tsx
 * HeaderBrand, 36px, 32px on phones), so it loads eagerly at high priority from a small WebP
 * per screen density instead of the 1000px /logo.png; width and height reserve the slot.
 */
import { pageBrand } from '@/lib/brand';

export const brandLogo = (): { src: string; srcSet: string } => ({ src: pageBrand().logo.mark, srcSet: pageBrand().logo.markSrcSet });

/** A larger copy for fallback thumbnails and notification icons. */
export const brandLogoLarge = (): string => pageBrand().logo.large;
