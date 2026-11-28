'use client';

import { PostType } from '@al-ummah/shared-types';
import { Card } from '@/components/ui/card';
import Link from '@/components/common/AppLink';
import {
  FileText,
  Image,
  BarChart3,
  Brain,
  Video,
  Film,
  Newspaper,
  GalleryHorizontal,
  Link2
} from 'lucide-react';

interface PostTypeSelectorProps {
  selected: PostType | null;
  onSelect: (type: PostType) => void;
  locale: string;
  allowCards?: boolean;
}

interface PostTypeCard {
  type: PostType;
  icon: React.ComponentType<{ className?: string }>;
  label: {
    en: string;
    ar: string;
  };
  description: {
    en: string;
    ar: string;
  };
}

const POST_TYPES: PostTypeCard[] = [
  {
    type: PostType.TEXT,
    icon: FileText,
    label: { en: 'Text', ar: 'نص' },
    description: { en: 'Share a message with your community', ar: 'شارك رسالة مع مجتمعك' }
  },
  {
    type: PostType.IMAGE,
    icon: Image,
    label: { en: 'Image', ar: 'صورة' },
    description: { en: 'Upload up to 10 images', ar: 'ارفع حتى ١٠ صور' }
  },
  {
    type: PostType.POLL,
    icon: BarChart3,
    label: { en: 'Poll', ar: 'استطلاع' },
    description: { en: 'Ask your audience a question', ar: 'اسأل جمهورك سؤالًا' }
  },
  {
    type: PostType.QUIZ,
    icon: Brain,
    label: { en: 'Quiz', ar: 'اختبار' },
    description: { en: 'Create an interactive quiz', ar: 'أنشئ اختبارًا تفاعليًا' }
  },
  {
    type: PostType.VIDEO,
    icon: Video,
    label: { en: 'Video', ar: 'مرئي' },
    description: { en: 'Share a video from your channel', ar: 'شارك مرئيًا من قناتك' }
  },
  {
    type: PostType.GIF,
    icon: Film,
    label: { en: 'GIF', ar: 'صورة متحركة' },
    description: { en: 'Add an animated GIF', ar: 'أضف صورة متحركة' }
  },
  // PostV2 kinds (packages/shared-types/src/post-schema.ts)
  {
    type: PostType.ARTICLE,
    icon: Newspaper,
    label: { en: 'Article', ar: 'مقال' },
    description: { en: 'Write an article with a cover', ar: 'اكتب مقالًا مع صورة غلاف' }
  },
  {
    type: PostType.CARDS,
    icon: GalleryHorizontal,
    label: { en: 'Cards', ar: 'بطاقات' },
    description: { en: 'Design a card from a verse, quote or message', ar: 'صمّم بطاقة من آية أو اقتباس أو رسالة' }
  },
  {
    type: PostType.LINK,
    icon: Link2,
    label: { en: 'Link', ar: 'رابط' },
    description: { en: 'Share a page from another website', ar: 'شارك صفحة من موقع آخر' }
  }
];

export function PostTypeSelector({ selected, onSelect, locale, allowCards = true }: PostTypeSelectorProps) {
  const ar = locale === 'ar';

  return (
    <div
      role="radiogroup"
      aria-label={ar ? 'نوع المنشور' : 'Post type'}
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:gap-4 xl:grid-cols-5"
    >
      {POST_TYPES.map((postType) => {
        const { icon: Icon, type } = postType;
        const disabled = type === PostType.CARDS && !allowCards;
        const isSelected = !disabled && selected === type;
        const label = ar ? postType.label.ar : postType.label.en;
        const description = disabled ? (ar ? 'متاحة لصنّاع المحتوى' : 'Available to creators') : ar ? postType.description.ar : postType.description.en;
        const content = (
          <div className="flex min-w-0 flex-col items-center gap-2 text-center md:gap-3">
            <div className={`rounded-full p-3 md:p-4 ${isSelected ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>
              <Icon aria-hidden="true" className="h-5 w-5 md:h-6 md:w-6" />
            </div>
            <div className="min-w-0 space-y-1">
              <h3 className={`text-sm font-semibold md:text-base ${isSelected ? 'text-primary' : disabled ? 'text-muted-foreground' : 'text-foreground'}`}>
                {label}
              </h3>
              <p className="whitespace-normal break-words text-xs text-muted-foreground md:text-sm">{description}</p>
            </div>
          </div>
        );

        if (disabled) {
          return (
            <Card key={type} className="min-w-0 border-dashed bg-muted/40 p-4 text-center md:p-5">
              <div role="radio" aria-disabled="true" aria-checked={false} aria-label={`${label} — ${description}`} data-post-type={type}>
                {content}
              </div>
              <Link className="mt-2 text-xs underline underline-offset-2 md:text-sm" href={`/${locale}/upgrade`}>
                {ar ? 'اطلب صلاحية صانع محتوى' : 'Request creator access'}
              </Link>
            </Card>
          );
        }

        return (
          <Card
            key={type}
            className={`min-w-0 cursor-pointer p-4 transition-all hover:border-primary/50 hover:shadow-lg active:scale-[0.98] md:p-5 ${isSelected
              ? 'border-2 border-primary bg-primary/5 shadow-md'
              : 'border-border hover:bg-muted/50'}`}
            onClick={() => onSelect(type)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(type);
              }
            }}
            role="radio"
            aria-checked={isSelected}
            tabIndex={0}
            data-post-type={type}
          >
            {content}
          </Card>
        );
      })}
    </div>
  );
}
