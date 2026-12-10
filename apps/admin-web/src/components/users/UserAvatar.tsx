import { ARABIC_INITIAL_STYLE, avatarInitials, isArabicInitial } from '@/components/search/autocomplete-model';

export interface UserAvatarProps {
  src?: string | null;
  /** Accessible subject name (used for initials unless `initialsName` is given). */
  name: string;
  /** Source string for initials when `name` is a localized unknown-user placeholder. */
  initialsName?: string;
  /** Accessible label for the initials fallback (e.g. "Avatar of {name}"). */
  label: string;
  size?: 'md' | 'lg';
  /** Hide below `sm` (640px) in dense table rows on narrow viewports. */
  mobileHidden?: boolean;
  testId?: string;
}

const SIZE_CLASSES = {
  md: { box: 'h-10 w-10', latinText: 'text-sm', arabicText: 'text-xl leading-none' },
  lg: { box: 'h-16 w-16', latinText: 'text-xl', arabicText: 'text-3xl leading-none' },
} as const;

/**
 * Circular user avatar: renders the photo when `src` is present, otherwise centered
 * initials (`avatarInitials`) with an accessible `role="img"` label.
 */
export function UserAvatar({ src, name, initialsName, label, size = 'md', mobileHidden = false, testId }: UserAvatarProps) {
  const { box, latinText, arabicText } = SIZE_CLASSES[size];
  if (src) {
    const imgDisplay = mobileHidden ? 'hidden sm:block' : 'block';
    return (
      // eslint-disable-next-line @next/next/no-img-element -- remote avatars from the images CDN
      <img
        src={src}
        alt=""
        className={`${imgDisplay} ${box} rounded-full object-cover shrink-0 bg-surface-2`}
        loading={size === 'lg' ? undefined : 'lazy'}
      />
    );
  }
  const initials = avatarInitials(initialsName ?? name);
  const arabic = isArabicInitial(initials);
  const boxDisplay = mobileHidden ? 'hidden sm:flex' : 'flex';
  return (
    <span data-help-exempt="avatar initials, named by the person's name"
      role="img"
      aria-label={label}
      dir="auto"
      style={arabic ? ARABIC_INITIAL_STYLE : undefined}
      data-testid={testId}
      className={`${boxDisplay} ${box} shrink-0 items-center justify-center rounded-full border border-border bg-surface-2 text-fg-muted font-semibold select-none ${arabic ? arabicText : latinText}`}
    >
      {initials}
    </span>
  );
}
