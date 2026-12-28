/**
 * The bulk panel's form: which fields are ticked, the rename rule, and the
 * values. One model for Studio's "Edit selected" (changes to existing
 * videos, PATCH /api/videos/bulk) and the upload queue's "Set values"
 * (initial values of queued files). Only ticked fields ever leave the form.
 */
import { commitTags, EMPTY_TAGS, tagProblem, type TagFieldValue } from '@/lib/tags/field';
import {
  inWrongField,
  orderedSubjects,
  previewRename,
  renamedTitles,
  staggeredTimes,
  TITLE_LANGUAGES,
  VIDEO_DESCRIPTION_MAX,
  type BulkTranslateField,
  type DigitStyle,
  type OrderDirection,
  type OrderKey,
  type RenameRule,
  type RenameRow,
  type RenameSubject,
  type StaggerUnit,
  type TextEditMode,
  type TitleLanguage,
} from '@al-ummah/shared-types';

export type BulkField = 'title' | 'description' | 'category' | 'language' | 'visibility' | 'playlists' | 'tags' | 'schedule' | 'comments';
export const BULK_FIELDS: readonly BulkField[] = ['title', 'description', 'category', 'language', 'visibility', 'playlists', 'tags', 'schedule', 'comments'];

export type RenameMode = 'pattern' | 'replace' | 'affix' | 'case' | 'remove-extension' | 'translate' | 'swap';
/** Each video's text from its own other language: a translation, or the two fields changing places */
export type DescriptionMode = TextEditMode | 'translate' | 'swap';
export type ContentLanguage = 'en' | 'ar' | 'ur' | 'fr';
export const CONTENT_LANGUAGES: readonly ContentLanguage[] = ['en', 'ar', 'ur', 'fr'];
export type CommentSetting = 'on' | 'held' | 'off';
export type TagsMode = 'add' | 'remove' | 'replace';

/** How one language's title changes: English and Arabic each have their own. */
export interface LanguageRule {
  mode: RenameMode;
  pattern: string;
  find: string;
  replace: string;
  ignoreCase: boolean;
  prefix: string;
  suffix: string;
  caseMode: 'upper' | 'lower' | 'title' | 'sentence';
}

/** The preview's ticks */
export interface RowChoice {
  /** Rows left out (subject ids) */
  excluded: string[];
  /** Rows left out of a swap; null: every row that isn't clearly in the wrong field */
  swapExcluded: string[] | null;
}

export interface RenameState extends RowChoice {
  /** Each language's own rule ("Lesson {n}" / "الدرس {n}") */
  rules: Record<TitleLanguage, LanguageRule>;
  /** Shared by both languages: a video gets the same {n} in each */
  start: number;
  step: number;
  pad: number;
  /** The title fields that change (each language ticked on its own) */
  languages: TitleLanguage[];
  arabicDigits: DigitStyle;
  /** The order {n} follows: the last quick sort chosen, and the ids in order (empty: list order) */
  orderKey: OrderKey;
  orderDir: OrderDirection;
  order: string[];
  /** Moved by hand since the last quick sort */
  orderCustom: boolean;
}

export interface DescriptionState {
  enabled: boolean;
  mode: DescriptionMode;
  text: string;
}

export interface BulkFormState {
  ticked: BulkField[];
  rename: RenameState;
  description: Record<TitleLanguage, DescriptionState>;
  descriptionRows: RowChoice;
  category: string;
  language: ContentLanguage;
  visibility: 'public' | 'unlisted' | 'private';
  playlistsAdd: string[];
  playlistsRemove: string[];
  /** Also put the selection, in the rename order, together in the playlists it is added to */
  playlistOrder: boolean;
  tagsMode: TagsMode;
  /** The tag field's tags and the text still in its box */
  tags: TagFieldValue;
  /** datetime-local value (the creator's zone) */
  scheduleStart: string;
  scheduleEvery: number;
  scheduleUnit: StaggerUnit;
  comments: CommentSetting;
}

export const EMPTY_RULE: LanguageRule = {
  mode: 'pattern',
  pattern: '{filename}',
  find: '',
  replace: '',
  ignoreCase: false,
  prefix: '',
  suffix: '',
  caseMode: 'title',
};

export const EMPTY_RENAME: RenameState = {
  rules: { en: { ...EMPTY_RULE }, ar: { ...EMPTY_RULE } },
  start: 1,
  step: 1,
  pad: 1,
  languages: ['en'],
  arabicDigits: 'arabic-indic',
  excluded: [],
  swapExcluded: null,
  orderKey: 'list',
  orderDir: 'asc',
  order: [],
  orderCustom: false,
};

export function emptyBulkForm(uiLanguage: TitleLanguage = 'en'): BulkFormState {
  return {
    ticked: [],
    rename: { ...EMPTY_RENAME, rules: { en: { ...EMPTY_RULE }, ar: { ...EMPTY_RULE } }, languages: [uiLanguage] },
    description: {
      en: { enabled: uiLanguage === 'en', mode: 'append', text: '' },
      ar: { enabled: uiLanguage === 'ar', mode: 'append', text: '' },
    },
    descriptionRows: { excluded: [], swapExcluded: null },
    category: '',
    language: uiLanguage,
    visibility: 'private',
    playlistsAdd: [],
    playlistsRemove: [],
    playlistOrder: false,
    tagsMode: 'add',
    tags: EMPTY_TAGS,
    scheduleStart: '',
    scheduleEvery: 1,
    scheduleUnit: 'days',
    comments: 'on',
  };
}

/** One language's translations to apply: reviewed texts, and videos of the run outside the selection. */
export interface TranslatedTexts {
  texts: ReadonlyMap<string, string>;
  onlyEmpty: boolean;
  extra: readonly RenameSubject[];
}
export type Translated = Partial<Record<BulkTranslateField, Partial<Record<TitleLanguage, TranslatedTexts>>>>;
const NO_TEXTS: ReadonlyMap<string, string> = new Map();

/** One language's rule, with the shared numbering. */
export function ruleOf(rename: RenameState, language: TitleLanguage = 'en', texts: ReadonlyMap<string, string> = NO_TEXTS): RenameRule {
  const rule = rename.rules[language];
  switch (rule.mode) {
    case 'pattern':
      return { kind: 'pattern', pattern: rule.pattern, start: rename.start, step: rename.step, pad: rename.pad };
    case 'replace':
      return { kind: 'replace', find: rule.find, replace: rule.replace, ignoreCase: rule.ignoreCase };
    case 'affix':
      return { kind: 'affix', prefix: rule.prefix, suffix: rule.suffix };
    case 'remove-extension':
      return { kind: 'remove-extension' };
    case 'translate':
      return { kind: 'translate', texts };
    case 'swap':
      return { kind: 'swap' };
    case 'case':
    default:
      return { kind: 'case', mode: rule.caseMode };
  }
}

/** Whether a language's rule says anything yet. */
export function ruleIsEmpty(rule: LanguageRule): boolean {
  if (rule.mode === 'pattern') return !rule.pattern;
  if (rule.mode === 'replace') return !rule.find;
  if (rule.mode === 'affix') return !rule.prefix && !rule.suffix;
  return false;
}

/** The patterns with {n} among the ticked languages (for "Continue numbering after"). */
export function numberedPatterns(rename: RenameState): string[] {
  return rename.languages.map((l) => rename.rules[l]).filter((r) => r.mode === 'pattern' && r.pattern.includes('{n}')).map((r) => r.pattern);
}

/** The subjects in the order the rename numbers them. */
export function orderedForRename<T extends RenameSubject>(form: BulkFormState, subjects: readonly T[]): T[] {
  return orderedSubjects(subjects, form.rename.order);
}

export const swapsTitles = (rename: RenameState): boolean => rename.languages.some((l) => rename.rules[l].mode === 'swap');
export const swapsDescriptions = (form: Pick<BulkFormState, 'description'>): boolean => TITLE_LANGUAGES.some((l) => form.description[l].enabled && form.description[l].mode === 'swap');

/** The rows left out: for a swap, unless chosen by hand, every text that isn't clearly in the wrong field. */
export function leftOut(choice: RowChoice, swap: boolean, subjects: readonly RenameSubject[]): string[] {
  if (!swap) return choice.excluded;
  return choice.swapExcluded ?? subjects.filter((s) => !inWrongField(s.title)).map((s) => s.id);
}

export function toggleRow<T extends RowChoice>(choice: T, swap: boolean, subjects: readonly RenameSubject[], id: string, include: boolean): T {
  const now = leftOut(choice, swap, subjects);
  const next = include ? now.filter((x) => x !== id) : Array.from(new Set([...now, id]));
  return { ...choice, [swap ? 'swapExcluded' : 'excluded']: next };
}

/** Both languages swap, or neither: what leaves one field must arrive in the other. */
export function withTitleMode(rename: RenameState, language: TitleLanguage, mode: RenameMode): RenameState {
  const other: TitleLanguage = language === 'en' ? 'ar' : 'en';
  const rules = { ...rename.rules, [language]: { ...rename.rules[language], mode } };
  if (mode === 'swap') return { ...rename, languages: ['en', 'ar'], rules: { ...rules, [other]: { ...rules[other], mode } }, swapExcluded: null };
  if (rename.rules[language].mode !== 'swap') return { ...rename, rules };
  return { ...rename, languages: [language], rules: { ...rules, [other]: { ...rules[other], mode: 'pattern' } } };
}

export function withDescriptionMode(form: BulkFormState, language: TitleLanguage, mode: DescriptionMode): BulkFormState {
  const other: TitleLanguage = language === 'en' ? 'ar' : 'en';
  const own = { ...form.description[language], mode };
  const { description } = form;
  if (mode === 'swap') {
    return { ...form, descriptionRows: { ...form.descriptionRows, swapExcluded: null }, description: { ...description, [language]: { ...own, enabled: true }, [other]: { ...description[other], mode, enabled: true } } };
  }
  if (description[language].mode !== 'swap') return { ...form, description: { ...description, [language]: own } };
  return { ...form, description: { ...description, [language]: own, [other]: { ...description[other], mode: 'append', enabled: false } } };
}

/** What a swap is for comes first: the misplaced texts, then the rest. */
const misplacedFirst = (subjects: readonly RenameSubject[], swap: boolean): readonly RenameSubject[] =>
  swap ? [...subjects.filter((s) => inWrongField(s.title)), ...subjects.filter((s) => !inWrongField(s.title))] : subjects;

/** The subjects, then the translated videos that are not among them (with a row in that language only). */
function withExtras(subjects: readonly RenameSubject[], translated: Translated[BulkTranslateField], languages: readonly TitleLanguage[]): RenameSubject[] {
  const known = new Set(subjects.map((s) => s.id));
  const extras = new Map<string, RenameSubject>();
  for (const language of languages) {
    for (const extra of translated?.[language]?.extra ?? []) {
      if (known.has(extra.id)) continue;
      const before = extras.get(extra.id);
      extras.set(extra.id, before ? { ...before, title: { ...before.title, ...extra.title }, only: [...(before.only ?? []), language] } : extra);
    }
  }
  return [...subjects, ...extras.values()];
}

/** The rename preview rows for the subjects, in the chosen order. */
export function renamePreview(form: BulkFormState, subjects: readonly RenameSubject[], translated?: Translated): RenameRow[] {
  const texts = translated?.title;
  const translates = form.rename.languages.filter((l) => form.rename.rules[l].mode === 'translate');
  return previewRename(withExtras(misplacedFirst(orderedForRename(form, subjects), swapsTitles(form.rename)), texts, translates), {
    rule: ruleOf(form.rename, 'en'),
    rules: { en: ruleOf(form.rename, 'en', texts?.en?.texts), ar: ruleOf(form.rename, 'ar', texts?.ar?.texts) },
    languages: form.rename.languages,
    arabicDigits: form.rename.arabicDigits,
    excluded: leftOut(form.rename, swapsTitles(form.rename), subjects),
  });
}

/**
 * The preview of the descriptions that differ per video (translated or swapped); none for text added
 * to every video. `subjects` hold the descriptions in place of the titles.
 */
export function descriptionPreview(form: BulkFormState, subjects: readonly RenameSubject[], translated?: Translated): RenameRow[] {
  const languages = TITLE_LANGUAGES.filter((l) => form.description[l].enabled && (form.description[l].mode === 'translate' || form.description[l].mode === 'swap'));
  if (!languages.length) return [];
  const texts = translated?.description;
  const rule = (l: TitleLanguage): RenameRule => (form.description[l].mode === 'swap' ? { kind: 'swap' } : { kind: 'translate', texts: texts?.[l]?.texts ?? NO_TEXTS });
  const rows = previewRename(withExtras(misplacedFirst(orderedForRename(form, subjects), swapsDescriptions(form)), texts, languages.filter((l) => form.description[l].mode === 'translate')), {
    rule: rule('en'),
    rules: { en: rule('en'), ar: rule('ar') },
    languages: [...languages],
    excluded: leftOut(form.descriptionRows, swapsDescriptions(form), subjects),
    maxLength: VIDEO_DESCRIPTION_MAX,
  });
  // Many videos share a description
  return rows.map((row) => ({ ...row, problems: row.problems.filter((p) => p !== 'duplicate') }));
}

/** The field's tags, the text still in its box included. */
export const formTags = (form: Pick<BulkFormState, 'tags'>): string[] => commitTags(form.tags).tags;

/** Why a ticked field can't be applied yet ('' when it can). */
export type FieldProblem = '' | 'rename_empty' | 'no_titles' | 'description_empty' | 'category_empty' | 'playlists_empty' | 'tags_empty' | 'tags_unfit' | 'schedule_empty';

export function fieldProblem(form: BulkFormState, field: BulkField, preview?: RenameRow[], descriptions?: RenameRow[]): FieldProblem {
  switch (field) {
    case 'title': {
      if (form.rename.languages.length === 0) return 'rename_empty';
      if (form.rename.languages.some((l) => ruleIsEmpty(form.rename.rules[l]))) return 'rename_empty';
      if (preview && Object.keys(renamedTitles(preview)).length === 0) return 'no_titles';
      return '';
    }
    case 'description': {
      const langs = (['en', 'ar'] as TitleLanguage[]).filter((l) => form.description[l].enabled);
      if (langs.length === 0) return 'description_empty';
      // Replacing with nothing clears it on purpose; adding nothing changes nothing
      const perVideo = !descriptions || Object.keys(renamedTitles(descriptions)).length > 0;
      return langs.some((l) => {
        const { mode, text } = form.description[l];
        return mode === 'translate' || mode === 'swap' ? perVideo : mode === 'replace' || text;
      }) ? '' : 'description_empty';
    }
    case 'category':
      return form.category ? '' : 'category_empty';
    case 'playlists':
      return form.playlistsAdd.length + form.playlistsRemove.length > 0 ? '' : 'playlists_empty';
    case 'tags':
      if (tagProblem(form.tags)) return 'tags_unfit';
      return form.tagsMode === 'replace' || formTags(form).length > 0 ? '' : 'tags_empty';
    case 'schedule':
      return form.scheduleStart && !Number.isNaN(new Date(form.scheduleStart).getTime()) ? '' : 'schedule_empty';
    default:
      return '';
  }
}

/** Text under Tags that can't be a tag: nothing is applied until it is corrected, or it would be lost. */
export const hasUnfitTags = (form: BulkFormState): boolean => form.ticked.includes('tags') && tagProblem(form.tags) !== null;

/** Ticked fields that can be applied. */
export function readyFields(form: BulkFormState, preview?: RenameRow[], descriptions?: RenameRow[]): BulkField[] {
  return form.ticked.filter((f) => fieldProblem(form, f, preview, descriptions) === '');
}

export interface BulkEditChanges {
  isPublic?: boolean;
  /** public | unlisted | private (D-SEO-5); the API's isPublic is kept for older API versions */
  visibility?: 'public' | 'unlisted' | 'private';
  category?: string | null;
  addTags?: string[];
  removeTags?: string[];
  replaceTags?: string[];
  language?: ContentLanguage;
  commentSettings?: CommentSetting;
  description?: Partial<Record<TitleLanguage, { mode: TextEditMode; text: string }>>;
  addPlaylists?: string[];
  removePlaylists?: string[];
}

export interface BulkEditRequest {
  changes: BulkEditChanges;
  /** New titles per video and language (from the preview) */
  titles: Record<string, Partial<Record<TitleLanguage, string>>>;
  /** New descriptions per video and language (translated or swapped) */
  descriptions?: Record<string, Partial<Record<TitleLanguage, string>>>;
  /** Which of them are reviewed translations from the other language */
  translation?: Partial<Record<BulkTranslateField, Partial<Record<TitleLanguage, { onlyEmpty: boolean }>>>>;
  /** Which of them are the video's two texts changing places */
  swap?: Partial<Record<BulkTranslateField, true>>;
  /** Publish time per video (ISO), in the subjects' order */
  publishAt: Record<string, string>;
}

/**
 * What the form asks for, from the ticked fields only. `subjects` are in
 * the order the creator sees them (numbering and staggering follow it).
 */
export function buildBulkRequest(form: BulkFormState, subjects: readonly RenameSubject[], perVideo: { descriptions?: readonly RenameSubject[]; translated?: Translated } = {}): BulkEditRequest {
  const ready = new Set(readyFields(form));
  const changes: BulkEditChanges = {};
  let titles: BulkEditRequest['titles'] = {};
  const publishAt: Record<string, string> = {};

  let descriptions: BulkEditRequest['titles'] = {};
  const translation: NonNullable<BulkEditRequest['translation']> = {};
  const swap: NonNullable<BulkEditRequest['swap']> = {};
  const translates = (field: BulkTranslateField, language: TitleLanguage) => {
    translation[field] = { ...translation[field], [language]: { onlyEmpty: perVideo.translated?.[field]?.[language]?.onlyEmpty ?? true } };
  };

  if (ready.has('title')) {
    titles = renamedTitles(renamePreview(form, subjects, perVideo.translated));
    if (Object.keys(titles).length) {
      if (swapsTitles(form.rename)) swap.title = true;
      for (const l of form.rename.languages) if (form.rename.rules[l].mode === 'translate') translates('title', l);
    }
  }
  if (ready.has('description')) {
    const description: BulkEditChanges['description'] = {};
    for (const lang of ['en', 'ar'] as TitleLanguage[]) {
      const d = form.description[lang];
      if (d.enabled && d.mode !== 'translate' && d.mode !== 'swap' && (d.mode === 'replace' || d.text)) description[lang] = { mode: d.mode, text: d.text };
    }
    if (Object.keys(description).length) changes.description = description;
    descriptions = renamedTitles(descriptionPreview(form, perVideo.descriptions ?? [], perVideo.translated));
    if (Object.keys(descriptions).length) {
      if (swapsDescriptions(form)) swap.description = true;
      for (const l of TITLE_LANGUAGES) if (form.description[l].enabled && form.description[l].mode === 'translate') translates('description', l);
    }
  }
  if (ready.has('category')) changes.category = form.category;
  if (ready.has('language')) changes.language = form.language;
  if (ready.has('visibility')) {
    changes.isPublic = form.visibility === 'public';
    changes.visibility = form.visibility;
  }
  if (ready.has('comments')) changes.commentSettings = form.comments;
  if (ready.has('playlists')) {
    if (form.playlistsAdd.length) changes.addPlaylists = [...form.playlistsAdd];
    if (form.playlistsRemove.length) changes.removePlaylists = [...form.playlistsRemove];
  }
  if (ready.has('tags')) {
    const tags = formTags(form);
    if (form.tagsMode === 'add') changes.addTags = tags;
    else if (form.tagsMode === 'remove') changes.removeTags = tags;
    else changes.replaceTags = tags;
  }
  if (ready.has('schedule')) {
    // Staggered in the same order the titles are numbered
    const ordered = orderedForRename(form, subjects);
    const times = staggeredTimes(new Date(form.scheduleStart), ordered.length, form.scheduleEvery, form.scheduleUnit);
    ordered.forEach((s, i) => {
      publishAt[s.id] = times[i];
    });
  }
  return {
    changes, titles, publishAt,
    ...(Object.keys(descriptions).length ? { descriptions } : {}),
    ...(Object.keys(translation).length ? { translation } : {}),
    ...(Object.keys(swap).length ? { swap } : {}),
  };
}

/** Whether the request would change anything. */
export function isEmptyRequest(request: BulkEditRequest): boolean {
  return Object.keys(request.changes).length === 0 && Object.keys(request.titles).length === 0 && Object.keys(request.descriptions ?? {}).length === 0 && Object.keys(request.publishAt).length === 0;
}
