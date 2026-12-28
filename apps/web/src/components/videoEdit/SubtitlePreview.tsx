'use client';

import React, { useEffect, useId, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import type { SubtitleCue } from '@/lib/api/subtitles-types';
import { formatSubtitleTime } from '@/lib/api/subtitle-utils';
import { formatNumber, fillTemplate } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { saveVowelMarks, vowelMarksSaved } from '@/lib/video/caption-font';
import { VOWEL_MARKS_FONT, captionFace } from '@/lib/video/caption-style';
import { isArabicCaption, vowelMarkRuns, type MarkedRun } from '@/lib/video/caption-vowel-marks';
import { AR_TRANSLATIONS, EN_TRANSLATIONS } from '@/lib/video/i18n/translations';

interface SubtitlePreviewProps {
  cues: SubtitleCue[];
  /** The file's language: Arabic captions can be shown with vowel marks, as in the player */
  language?: string | null;
  warnings?: string[];
  className?: string;
}

/** A cue's text with the vowel marks font on the parts it may draw (never Quran text). */
function MarkedText({ text, runs }: { text: string; runs: MarkedRun[] }) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const run of runs) {
    parts.push(text.slice(at, run.start));
    parts.push(
      <span key={run.start} data-vowel-marks style={captionFace(VOWEL_MARKS_FONT)}>
        {text.slice(run.start, run.end)}
      </span>,
    );
    at = run.end;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/**
 * SubtitlePreview Component
 *
 * Shows the first 5 cues from an uploaded subtitle file
 * with timing and validation warnings.
 *
 * Mobile-first responsive design.
 */
export default function SubtitlePreview({
  cues,
  language,
  warnings = [],
  className = '',
}: SubtitlePreviewProps) {
  const { t, lang } = useLanguage();
  const fonts = (lang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS).chrome.captionFonts;
  const arabic = isArabicCaption(language);
  const [vowelMarks, setVowelMarks] = useState(false);
  useEffect(() => setVowelMarks(vowelMarksSaved()), []);
  const fontId = useId();
  const runs = useMemo(() => (arabic && vowelMarks ? vowelMarkRuns(cues) : []), [arabic, vowelMarks, cues]);

  if (cues.length === 0) {
    return null;
  }

  return (
    <div className={`space-y-3 ${className}`}>
      {/* Preview Header */}
      <div className="flex items-center justify-between">
        <h4 className="
          text-sm
          md:text-base
          font-semibold
          dark:text-white
        ">
          {t.subtitle?.preview || 'Caption preview'}
        </h4>
        <span className="
          text-xs
          md:text-sm
          text-gray-600
          dark:text-gray-400
        ">
          {t.subtitle?.showingFirst5 || 'Showing first 5 cues'}
        </span>
      </div>

      {arabic && (
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm text-foreground">
            <label htmlFor={fontId}>{fonts.label}</label>
            <select
              id={fontId}
              data-testid="subtitle-preview-font"
              value={vowelMarks ? VOWEL_MARKS_FONT : 'usual'}
              aria-describedby={vowelMarks ? `${fontId}-hint` : undefined}
              onChange={(e) => {
                const on = e.target.value === VOWEL_MARKS_FONT;
                setVowelMarks(on);
                saveVowelMarks(on);
              }}
              className="min-h-11 rounded-md border border-border bg-card px-2 text-foreground"
            >
              <option value="usual">{fonts.usual}</option>
              <option value={VOWEL_MARKS_FONT}>{fonts.vowelMarks}</option>
            </select>
          </div>
          {vowelMarks && <p id={`${fontId}-hint`} className="text-xs text-muted-foreground">{fonts.vowelMarksHint}</p>}
        </div>
      )}

      {/* Warnings (if any) */}
      {warnings.length > 0 && (
        <div className="
          p-3
          md:p-4
          bg-orange-50
          dark:bg-orange-900/20
          border
          border-orange-200
          dark:border-orange-800
          rounded-lg
          space-y-2
        ">
          <div className="flex items-start gap-2">
            <AlertCircle className="
              w-4 h-4
              md:w-5 md:h-5
              text-orange-600
              dark:text-orange-400
              flex-shrink-0
              mt-0.5
            " />
            <div className="flex-1 min-w-0">
              <p className="
                text-xs
                md:text-sm
                font-medium
                text-orange-800
                dark:text-orange-300
                mb-1
              ">
                {t.subtitle?.warnings || 'Potential Issues Detected'}
              </p>
              <ul className="
                space-y-1
                text-xs
                md:text-sm
                text-orange-700
                dark:text-orange-400
                list-disc
                list-inside
              ">
                {warnings.map((warning, index) => (
                  <li key={index} className="break-words">{warning}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* Cues Preview */}
      <div className="
        space-y-2
        md:space-y-3
        max-h-64
        md:max-h-96
        overflow-y-auto
        pr-2
      ">
        {cues.slice(0, 5).map((cue, index) => (
          <div
            key={index}
            className="
              p-3
              md:p-4
              bg-gray-50
              dark:bg-gray-800
              border
              border-gray-200
              dark:border-gray-700
              rounded-lg
              space-y-2
            "
          >
            {/* Timing */}
            <div className="
              flex
              items-center
              gap-2
              text-xs
              md:text-sm
              font-mono
              text-gray-600
              dark:text-gray-400
            ">
              <span className="font-semibold">
                [{formatSubtitleTime(cue.startTime)} → {formatSubtitleTime(cue.endTime)}]
              </span>
            </div>

            {/* Subtitle Text */}
            <p lang={language ?? undefined} dir={arabic ? 'rtl' : undefined} className="
              text-sm
              md:text-base
              text-gray-900
              dark:text-gray-100
              leading-relaxed
              break-words
            ">
              <MarkedText text={cue.text} runs={runs[index] ?? []} />
            </p>
          </div>
        ))}
      </div>

      {/* Footer */}
      {cues.length > 5 && (
        <p className="
          text-xs
          md:text-sm
          text-gray-600
          dark:text-gray-400
          text-center
          py-2
        ">
          {(t.subtitle?.moreCues ? fillTemplate(lang, t.subtitle.moreCues, { count: cues.length - 5 }) : '') ||
            `+${formatNumber(lang, cues.length - 5)} more cues`}
        </p>
      )}

      {/* Success Indicator */}
      {warnings.length === 0 && (
        <div className="
          flex
          items-center
          gap-2
          p-3
          md:p-4
          bg-green-50
          dark:bg-green-900/20
          border
          border-green-200
          dark:border-green-800
          rounded-lg
        ">
          <CheckCircle2 className="
            w-4 h-4
            md:w-5 md:h-5
            text-green-600
            dark:text-green-400
            flex-shrink-0
          " />
          <p className="
            text-xs
            md:text-sm
            text-green-800
            dark:text-green-300
            font-medium
          ">
            {t.subtitle?.noIssues || 'No issues found. The captions look good.'}
          </p>
        </div>
      )}
    </div>
  );
}
