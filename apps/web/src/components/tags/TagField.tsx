'use client';

/**
 * The website's one tag field (docs/features/25-tag-suggestions.md): tags as chips with a remove
 * button, in the same box as the text being typed. A comma, a hashtag, Enter, a paste or leaving
 * the field makes tags of the text; what can't be a tag stays in the box with the reason. It
 * offers tags found in the video itself and the channel's most used tags under the box, lists the
 * channel's tags and Islamic terms while typing (never before: a list would cover the form), and after
 * a tag is added offers it in the other language. Nothing is ever added without a tap.
 *
 * The form keeps the value (`{ tags, draft }`) and calls `commitTags` on Save, so text left in the
 * box is never lost.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Tag, X } from 'lucide-react';
import {
  fillTemplate, MAX_TAGS, splitTagDraft, tagFieldTranslations, tagKey, tagLanguage, tagProblemText,
  type TagLanguage, type TagSuggestion,
} from '@al-ummah/shared-types';
import { Autocomplete, type AutocompleteOption } from '@/components/ui/Autocomplete';
import { hintClass, labelClass } from '@/components/bulkEdit/RenameFields';
import { useLanguage } from '@/hooks/useLanguage';
import { useTagsFromVideo, type TagSourceVideo } from '@/hooks/useTagsFromVideo';
import { getTagCounterparts, getTagSuggestions } from '@/lib/api/tag-client';
import { logger } from '@/lib/logger-client';
import { addTags, commitTags, tagProblem, typeTags, type TagFieldValue } from '@/lib/tags/field';
import { TagOffers, type TagOffer } from './TagOffers';

interface TagFieldProps {
  value: TagFieldValue;
  onChange: (value: TagFieldValue) => void;
  /** Whose tags are suggested; without it there are no suggestions */
  channelId?: string | null;
  /** What the tags are for: with it, tags found in its text and captions are offered */
  video?: TagSourceVideo;
  /** The tags are for a live stream, which has no video to speak of yet */
  isStream?: boolean;
  /** Look things up only once the field is used (a page with many of them) */
  lookWhenUsed?: boolean;
  /** Tags to choose from in place of the channel's (tags to remove): no other-language offers */
  choices?: readonly string[];
  /** Default: "Tags" */
  label?: string;
  hideLabel?: boolean;
  hint?: string;
  disabled?: boolean;
  inputId?: string;
  testId: string;
}

/** The part being typed, without its hash */
const typedPart = (text: string) => splitTagDraft(text).draft.replace(/^[#＃\s]+/, '');
const MAX_SHOWN = 8;
/** Tags from the video shown at a time; the next ones follow as these are added or dismissed */
const FROM_VIDEO_SHOWN = 10;

export function TagField({ value, onChange, channelId, video, isStream, lookWhenUsed, choices, label, hideLabel, hint, disabled, inputId, testId }: TagFieldProps) {
  const { lang } = useLanguage();
  const t = tagFieldTranslations(lang);
  const ownId = useId().replace(/:/g, '');
  const id = inputId ?? `tags-${ownId}`;
  const problem = tagProblem(value);
  const name = label ?? t.label;

  // The newest value: events can come faster than renders (a paste, then leaving the field)
  const latest = useRef(value);
  latest.current = value;
  const input = useRef<HTMLInputElement>(null);
  const [popupHost, setPopupHost] = useState<HTMLDivElement | null>(null);

  const [offered, setOffered] = useState<Array<TagOffer & { language: TagLanguage; from: string }>>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const offerCounterparts = useCallback((added: string[]) => {
    if (!channelId || choices || !added.length) return;
    getTagCounterparts(channelId, added)
      .then((counterparts) => {
        if (!active.current) return;
        const fresh = counterparts.flatMap((c) => (c.counterpart && c.counterpartLanguage ? [{ tag: c.counterpart, language: c.counterpartLanguage, from: c.tag }] : []));
        setOffered((prev) => {
          const seen = new Set(prev.map((o) => tagKey(o.tag)));
          return [...prev, ...fresh.filter((o) => !seen.has(tagKey(o.tag)) && !!seen.add(tagKey(o.tag)))];
        });
      })
      .catch((error: unknown) => logger.debug('[TagField] No tags in the other language', { error }));
  }, [channelId, choices]);

  const update = useCallback((next: TagFieldValue, offer = true) => {
    const before = latest.current;
    if (next === before || (next.draft === before.draft && next.tags === before.tags)) return;
    latest.current = next;
    onChange(next);
    if (offer) offerCounterparts(next.tags.filter((tag) => !before.tags.includes(tag)));
  }, [onChange, offerCounterparts]);

  const commit = useCallback(() => update(commitTags(latest.current)), [update]);

  const pick = (tag: string) => {
    const { draft, tags } = latest.current;
    // The text before the part being completed stays as it is
    const part = splitTagDraft(draft).draft;
    const rest = draft.slice(0, draft.length - part.length).trimEnd();
    const next = addTags({ tags, draft: rest }, [tag], choices ? Infinity : MAX_TAGS);
    // No room: what was picked waits in the box with the reason
    update(next.tags.length === tags.length && tags.length >= MAX_TAGS && !choices ? { tags, draft: `${rest}${rest && ' '}${tag}` } : next);
  };

  const remove = (tag: string) => {
    update({ ...latest.current, tags: latest.current.tags.filter((other) => other !== tag) });
    setOffered((prev) => prev.filter((o) => o.from !== tag));
    input.current?.focus();
  };

  /** Text pasted or dropped: a list becomes tags at once, a plain word stays in the box to edit. */
  const insert = (event: React.ClipboardEvent<HTMLInputElement> | React.DragEvent<HTMLInputElement>, text: string) => {
    if (!splitTagDraft(text).finished && !/[#＃]/.test(text)) return;
    event.preventDefault();
    const el = event.currentTarget;
    const { draft, tags } = latest.current;
    const start = el.selectionStart ?? draft.length;
    update(commitTags({ tags, draft: `${draft.slice(0, start)}${text}${draft.slice(el.selectionEnd ?? start)}` }));
  };

  // Leaving by a press waits for its end: tags wrapping onto a new line would move the button being pressed
  const pressing = useRef(false);
  useEffect(() => {
    const down = () => { pressing.current = true; };
    const up = () => { pressing.current = false; };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);
  const leave = () => {
    if (!pressing.current) {
      commit();
      return;
    }
    const after = () => {
      window.removeEventListener('pointerup', after);
      window.removeEventListener('pointercancel', after);
      // Back in the field by then (the box itself was pressed, or Save sent it back): still being typed
      setTimeout(() => { if (active.current && document.activeElement !== input.current) commit(); }, 0);
    };
    window.addEventListener('pointerup', after);
    window.addEventListener('pointercancel', after);
  };

  // --- Suggestions while typing -------------------------------------------------------------
  const [mostUsed, setMostUsed] = useState<TagSuggestion[]>([]);
  const [used, setUsed] = useState(false);
  const waiting = !!lookWhenUsed && !used;
  useEffect(() => {
    if (waiting || !channelId || choices) return;
    let current = true;
    getTagSuggestions(channelId, '', 50)
      .then((list) => { if (current) setMostUsed(list); })
      .catch((error: unknown) => logger.debug('[TagField] No tag suggestions', { error }));
    return () => {
      current = false;
      setMostUsed([]);
    };
  }, [waiting, channelId, choices]);

  const taken = useMemo(() => new Set(value.tags.map(tagKey)), [value.tags]);
  const toOption = useCallback((tag: string, group: string): AutocompleteOption => ({ id: `tag:${tagKey(tag)}`, label: tag, group, value: tag, icon: <Tag className="h-4 w-4" /> }), []);
  const options = useMemo(
    () => (choices ?? mostUsed.map((s) => s.tag)).filter((tag) => !taken.has(tagKey(tag))).map((tag) => toOption(tag, 'channel')),
    [choices, mostUsed, taken, toOption],
  );
  const groups = useMemo(() => (choices ? undefined : [{ key: 'channel', label: t.channelTags }, { key: 'glossary', label: t.islamicTerms }]), [choices, t]);
  const load = channelId && !choices
    ? async (query: string) => (await getTagSuggestions(channelId, query)).filter((s) => !taken.has(tagKey(s.tag))).map((s) => toOption(s.tag, s.source))
    : undefined;

  // --- From this video ----------------------------------------------------------------------
  const { found, looking } = useTagsFromVideo(channelId, disabled || choices || waiting ? undefined : video, value.tags);
  const fromVideo = found
    .filter((s) => !taken.has(tagKey(s.tag)) && !dismissed.has(tagKey(s.tag)))
    .slice(0, FROM_VIDEO_SHOWN)
    .map((s) => ({ tag: s.tag, language: s.language, about: t.sources[s.source] }));
  const fromVideoKeys = new Set(fromVideo.map((o) => tagKey(o.tag)));

  // --- Other language -----------------------------------------------------------------------
  const offers = offered
    .filter((o) => !taken.has(tagKey(o.tag)) && !dismissed.has(tagKey(o.tag)) && !fromVideoKeys.has(tagKey(o.tag)))
    .map((o) => ({ ...o, note: t.languages[o.language] }));
  const addOffers = (tags: string[]) => update(addTags(latest.current, tags, MAX_TAGS), false);
  // --- The channel's most used tags, or the tags to choose from ------------------------------
  const shownKeys = new Set([...fromVideoKeys, ...offers.map((o) => tagKey(o.tag))]);
  const own = (choices ?? mostUsed.map((s) => s.tag))
    .filter((tag) => !taken.has(tagKey(tag)) && !dismissed.has(tagKey(tag)) && !shownKeys.has(tagKey(tag)))
    .slice(0, MAX_SHOWN)
    .map((tag) => ({ tag, language: tagLanguage(tag) }));
  const dismiss = (tag: string) => setDismissed((prev) => new Set(prev).add(tagKey(tag)));

  return (
    // min-w-0: a long tag is cut with "…", it never widens a form laid out as a grid
    <div className="min-w-0" data-testid={`${testId}-field`}>
      <label htmlFor={id} className={hideLabel ? 'sr-only' : labelClass}>{name}</label>
      <div className="relative mt-1">
        {/* A press anywhere in the box goes to the text, as in any text field */}
        <div className="tag-box" data-problem={problem ?? undefined} data-disabled={disabled || undefined} onClick={(event) => { if (event.target === event.currentTarget) input.current?.focus(); }}>
          <ul className="contents" aria-label={name}>
            {value.tags.map((tag) => (
              <li key={tag} className="tag-chip" title={tag} data-testid={`${testId}-tag`}>
                <bdi lang={tagLanguage(tag) ?? undefined} className="tag-chip-text">{tag}</bdi>
                <button type="button" className="tag-x" disabled={disabled} onClick={() => remove(tag)} aria-label={fillTemplate(lang, t.remove, { tag })} data-testid={`${testId}-remove`}>
                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
          <Autocomplete
            className="tag-box-input"
            value={value.draft}
            onValueChange={(text) => update(typeTags(latest.current, text))}
            options={options}
            load={load}
            loadKey={channelId ?? ''}
            minChars={1}
            queryOf={typedPart}
            groups={groups}
            maxOptions={MAX_SHOWN}
            hideNoMatches
            onSelect={(option) => pick(option.value as string)}
            onSubmit={commit}
            label={name}
            inputId={id}
            testId={testId}
            inputRef={input}
            popupHost={popupHost}
            popupBelow
            inputProps={{
              placeholder: value.tags.length || choices ? undefined : t.placeholder,
              disabled,
              enterKeyHint: 'done',
              'aria-describedby': `${id}-hint${problem ? ` ${id}-problem` : ''}`,
              'aria-invalid': problem ? true : undefined,
              onPaste: (event) => insert(event, event.clipboardData.getData('text')),
              onDrop: (event) => insert(event, event.dataTransfer.getData('text')),
              onFocus: () => setUsed(true),
              onBlur: leave,
              onKeyDown: (event) => {
                const last = latest.current.tags.at(-1);
                if (event.key === 'Backspace' && !event.repeat && !latest.current.draft && last !== undefined) {
                  event.preventDefault();
                  remove(last);
                }
              },
            }}
          />
        </div>
        <div ref={setPopupHost} />
      </div>
      {problem && (
        <p id={`${id}-problem`} role="alert" className="mt-1 text-sm text-[var(--fanous-color-error-text)]" data-testid={`${testId}-problem`}>{tagProblemText(lang, problem)}</p>
      )}
      <p id={`${id}-hint`} className={hintClass}>{hint ?? t.hint}</p>
      {!disabled && <TagOffers title={isStream ? t.fromStream : t.fromVideo} offers={fromVideo} addAll onAdd={(tags) => update(addTags(latest.current, tags, MAX_TAGS))} onDismiss={dismiss} pending={looking ? t.looking : undefined} testId={`${testId}-from-video`} />}
      {!disabled && <TagOffers title={t.otherLanguage} offers={offers} addAll onAdd={addOffers} onDismiss={dismiss} testId={`${testId}-other-language`} />}
      {!disabled && (choices
        ? <TagOffers title={t.choices} offers={own} addLabel={t.choose} onAdd={(tags) => update(addTags(latest.current, tags, Infinity))} testId={`${testId}-choices`} />
        : <TagOffers title={t.channelTags} offers={own} onAdd={(tags) => update(addTags(latest.current, tags, MAX_TAGS))} onDismiss={dismiss} testId={`${testId}-channel-tags`} />)}
    </div>
  );
}

export default TagField;
