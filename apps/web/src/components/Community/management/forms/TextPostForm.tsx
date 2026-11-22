'use client';

import { useRef } from 'react';
import { QafSourcePicker } from './QafSourcePicker';

import { charactersLeft, charactersOver } from '@/lib/format/characters';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';

interface TextPostFormProps {
  channelId?: string;
  content: string;
  onChange: (content: string) => void;
  locale: string;
  postLocale: 'en' | 'ar';
  error?: string;
}

const MAX_CHARS = 5000;

export function TextPostForm({ channelId, content, onChange, locale, postLocale, error }: TextPostFormProps) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const isRTL = locale === 'ar';
  const remaining = MAX_CHARS - content.length;
  const isNearLimit = remaining < 100;
  const isOverLimit = remaining < 0;

  return (
    <div className="space-y-3">
      <Label htmlFor="content" className="text-sm md:text-base">
        {isRTL ? 'المحتوى' : 'Content'}
      </Label>

      {channelId && <QafSourcePicker channelId={channelId} postLocale={postLocale} editor={editor} value={content} onChange={onChange} maxLength={MAX_CHARS} />}
      <Textarea
        ref={editor}
        id="content"
        value={content}
        onChange={(e) => onChange(e.target.value)}
        placeholder={isRTL
          ? 'شارك أفكارك مع مجتمعك...'
          : 'Share your thoughts with your community...'
        }
        // The post's own direction, whatever the page's: an Arabic post edited on the English page reads RTL.
        // Until it has a letter, the page's: an empty textarea with dir=auto is left to right in Chrome, so
        // the Arabic placeholder and the caret would start on the wrong side
        dir={/\p{L}/u.test(content) ? 'auto' : isRTL ? 'rtl' : 'ltr'}
        // A full editor area (owner review), sized for the rich text editor that replaces it.
        // Inline: theme/system.css sets textarea { min-height: 44px } unlayered, above any utility.
        style={{ minHeight: 'clamp(16rem, 45vh, 28rem)', resize: 'none', fieldSizing: 'content' } as React.CSSProperties}
        className={`text-sm leading-relaxed md:text-base ${error ? 'border-destructive' : ''}`}
        data-testid="post-content-editor"
        maxLength={MAX_CHARS}
      />

      <div className={`
        flex
        items-center
        justify-between
        text-xs md:text-sm
      `}>
        <span className={`
          ${isOverLimit
            ? 'text-destructive font-semibold'
            : isNearLimit
            ? 'text-orange-500'
            : 'text-muted-foreground'
          }
        `}>
          {remaining >= 0 ? charactersLeft(isRTL, remaining) : charactersOver(isRTL, Math.abs(remaining), { limit: true })}
        </span>

        {error && (
          <span className="text-destructive text-xs md:text-sm">
            {error}
          </span>
        )}
      </div>
    </div>
  );
}
