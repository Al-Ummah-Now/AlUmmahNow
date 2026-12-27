'use client';

/**
 * Studio › Design › Layout (wiki AUN-CHANNEL-DESIGN §7): the Home tab as a list of entries, page-builder
 * blocks and the channel's sections, top to bottom.
 *
 * - Without a layout the list is the sections in their order; nothing is written until a change.
 *   A section the layout doesn't name (added since) is listed at the end, where the page shows it.
 * - Blocks: add (the channel's block types), edit, duplicate, remove (the tab's Undo brings it back).
 *   Image, gallery and text-and-image blocks (and a hero with an image) take the channel's own images
 *   through the library picker (ImagePicker): never a URL or a raw id.
 *   Sections: move only; their content and removal stay in Sections.
 * - Move by drag, the arrow buttons, or Alt+↑/↓ on an entry; every move, add and remove is announced.
 */

import React, { useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, GripVertical, Pencil, Plus } from 'lucide-react';
import { Trash2 } from '@/components/ui/lucide-legacy-icons';
import {
  DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ALIGNS, BLOCK_REF_ID, CHANNEL_LAYOUT_BLOCK_TYPES, DEFAULT_STYLE, MAX_CARD_ITEMS, MAX_CHANNEL_LAYOUT, MAX_FAQ, MAX_GALLERY, MAX_HERO_BUTTONS, MAX_STATS,
  SPACES, STYLE_OPTIONS, TONES, WIDTHS, emptyPageBlock, fillTemplate, formatInteger, getLocalizedValue, isBlockComplete, layoutFromSections, newBlockId,
  type BlockStyle, type ChannelLayoutBlockType, type HeroButton, type StatItem, type ChannelLayoutEntry, type DesignStudioTranslations, type PageBlock, type PageBlockOf,
} from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import { useLanguage } from '@/hooks/useLanguage';
import { resolveSectionTitle, sectionLabelKey, type PopulatedChannelSection } from '@/components/ChannelSections/sectionData';
import { ImageField } from './ImagePicker';

type Text = DesignStudioTranslations;
type Locale = 'en' | 'ar';

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
const field = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const BLOCK_NAME: Record<ChannelLayoutBlockType, keyof Text> = {
  hero: 'blockHero', markdown: 'blockMarkdown', image: 'blockImage', gallery: 'blockGallery', columns: 'blockColumns', cardgrid: 'blockCardgrid',
  cta: 'blockCta', quote: 'blockQuote', faq: 'blockFaq', stats: 'blockStats', video: 'blockVideo', divider: 'blockDivider',
};

/** Every channel block type: image blocks choose from the channel's own images (Design › Your images). */
const OFFERED_BLOCK_TYPES = CHANNEL_LAYOUT_BLOCK_TYPES;

/**
 * A channel block's media_id holds a channel image id (a string; lib/channel-design/media.ts): the
 * page-builder type names it number for the CMS library, so the editor reads and writes it through these.
 */
const imageIdOf = (mediaId: unknown): string | null => (typeof mediaId === 'string' && mediaId ? mediaId : null);
const asMediaId = (id: string | null) => id as unknown as number | null;

/** The entries the editor shows: the layout (or the sections as they are), then any section it doesn't name. */
export function shownLayout(layout: readonly ChannelLayoutEntry[] | null, sections: readonly { id: string; position?: number | null }[]): ChannelLayoutEntry[] {
  const base = layout ? [...layout] : layoutFromSections(sections);
  const named = new Set(base.flatMap((e) => (e.kind === 'section' ? [e.sectionId] : [])));
  const used = new Set(base.map(entryId));
  let n = base.length;
  for (const s of sections) {
    if (named.has(s.id)) continue;
    while (used.has(`s-${++n}`));
    used.add(`s-${n}`);
    base.push({ kind: 'section', id: `s-${n}`, sectionId: s.id });
  }
  return base;
}

export const entryId = (e: ChannelLayoutEntry) => (e.kind === 'section' ? e.id : e.block.id);

/** A pasted link to a video or playlist on this site, or a bare id → { kind, id } */
export function parseFeatured(input: string): { kind?: 'video' | 'playlist'; id: string } | null {
  const value = input.trim();
  if (BLOCK_REF_ID.test(value)) return { id: value };
  try {
    const url = new URL(value);
    const v = url.searchParams.get('v') ?? url.searchParams.get('list');
    if (v && BLOCK_REF_ID.test(v)) return { kind: url.searchParams.has('list') && !url.searchParams.has('v') ? 'playlist' : 'video', id: v };
    const m = url.pathname.match(/\/(video|watch|playlist|playlists)\/([^/]+)\/?$/);
    if (m && BLOCK_REF_ID.test(decodeURIComponent(m[2]))) return { kind: m[1].startsWith('playlist') ? 'playlist' : 'video', id: decodeURIComponent(m[2]) };
  } catch { /* not a link */ }
  return null;
}

/** Each entry's name: the block type, or the section's own title */
export function useEntryNames(sections: readonly PopulatedChannelSection[] | null, text: Text, locale: Locale): (e: ChannelLayoutEntry) => string {
  const { t } = useLanguage();
  const byId = useMemo(() => new Map((sections ?? []).map((s) => [s.id, s])), [sections]);
  return (e) => {
    if (e.kind === 'block') return text[BLOCK_NAME[e.block.type as ChannelLayoutBlockType]] as string;
    const s = byId.get(e.sectionId);
    if (!s) return text.layoutSection;
    const typeLabel = (t.channelSections.labels as Record<string, string>)[sectionLabelKey(s)] ?? s.type;
    return resolveSectionTitle(getLocalizedValue(s.titleLocalized, s.title, locale), typeLabel);
  };
}

/** A block's own words, for its line in the list */
function snippetOf(block: PageBlock): string {
  const b = block as unknown as Record<string, unknown>;
  for (const k of ['title', 'heading', 'text', 'label', 'caption', 'alt', 'ref_id']) {
    const v = b[k];
    if (typeof v === 'string' && v.trim()) return v.replace(/[#*_>`]/g, '').trim().slice(0, 120);
  }
  return '';
}

const httpsOk = (url: string) => url === '' || /^https:\/\/[^\s/$.?#].[^\s]*$/i.test(url);

interface Props {
  layout: ChannelLayoutEntry[] | null;
  /** The channel's sections in their stored order (null while loading) */
  sections: PopulatedChannelSection[] | null;
  /** A change; `coalesce` names a text field, so typing makes one undo step, not one per key */
  onChange: (layout: ChannelLayoutEntry[], coalesce?: string) => void;
  text: Text;
  locale: Locale;
}

export function LayoutEditor({ layout, sections, onChange, text, locale }: Props) {
  const entries = useMemo(() => shownLayout(layout, sections ?? []), [layout, sections]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState<ChannelLayoutBlockType>('hero');
  const [announcement, setAnnouncement] = useState('');
  const listRef = useRef<HTMLOListElement>(null);
  const nameOf = useEntryNames(sections, text, locale);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

  const commit = (next: ChannelLayoutEntry[], coalesce?: string) => onChange(next, coalesce);

  const move = (from: number, to: number, focus = false) => {
    if (to < 0 || to >= entries.length || from === to) return;
    const next = arrayMove(entries, from, to);
    commit(next);
    setAnnouncement(fill(text.layoutMoved, { name: nameOf(entries[from]), position: formatInteger(locale, to + 1), total: formatInteger(locale, entries.length) }));
    if (focus) {
      const id = entryId(entries[from]);
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-entry="${id}"] [data-move-handle]`)?.focus());
    }
  };

  const add = () => {
    if (entries.length >= MAX_CHANNEL_LAYOUT) return;
    const block = emptyPageBlock(adding, newBlockId());
    commit([...entries, { kind: 'block', block }]);
    setOpen(block.id);
    setAnnouncement(fill(text.layoutAdded, { name: text[BLOCK_NAME[adding]] as string }));
  };

  const duplicate = (index: number) => {
    const e = entries[index];
    if (e.kind !== 'block' || entries.length >= MAX_CHANNEL_LAYOUT) return;
    const copy = { kind: 'block' as const, block: { ...structuredCloneSafe(e.block), id: newBlockId() } };
    commit([...entries.slice(0, index + 1), copy, ...entries.slice(index + 1)]);
    setAnnouncement(fill(text.layoutAdded, { name: nameOf(e) }));
  };

  const remove = (index: number) => {
    const e = entries[index];
    if (e.kind !== 'block') return;
    commit(entries.filter((_, i) => i !== index));
    setAnnouncement(fill(text.layoutRemoved, { name: nameOf(e) }));
  };

  const update = (index: number, block: PageBlock, coalesce?: string) => {
    commit(entries.map((e, i) => (i === index ? { kind: 'block', block } : e)), coalesce ? `${block.id}:${coalesce}` : undefined);
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = entries.findIndex((e) => entryId(e) === active.id);
    const to = entries.findIndex((e) => entryId(e) === over.id);
    if (from >= 0 && to >= 0) move(from, to);
  };

  const full = entries.length >= MAX_CHANNEL_LAYOUT;

  return (
    <fieldset className="min-w-0 space-y-3" data-testid="design-layout">
      <legend className="text-base font-semibold text-foreground">{text.layoutHeading}</legend>
      <p className="text-sm text-muted-foreground">{text.layoutHelp}</p>
      {!layout && <p className="text-sm text-muted-foreground" data-testid="design-layout-as-sections">{text.layoutAsSections}</p>}
      <p className="sr-only" role="status" aria-live="polite" data-testid="design-layout-status">{announcement}</p>

      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={entries.map(entryId)} strategy={verticalListSortingStrategy}>
          <ol ref={listRef} className="space-y-2" data-testid="design-layout-list">
            {entries.map((entry, index) => (
              <EntryCard
                key={entryId(entry)}
                entry={entry}
                index={index}
                total={entries.length}
                name={nameOf(entry)}
                open={open === entryId(entry)}
                onToggle={() => setOpen((o) => (o === entryId(entry) ? null : entryId(entry)))}
                onMove={(to, focus) => move(index, to, focus)}
                onDuplicate={() => duplicate(index)}
                onRemove={() => remove(index)}
                onUpdate={(block, coalesce) => update(index, block, coalesce)}
                canDuplicate={!full}
                text={text}
                locale={locale}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-col gap-1 text-sm font-medium text-foreground">
          {text.layoutAddLabel}
          <ThemedSelectField value={adding} onChange={(e) => setAdding(e.target.value as ChannelLayoutBlockType)} data-testid="design-layout-add-type" disabled={full}>
            {OFFERED_BLOCK_TYPES.map((type) => <option key={type} value={type}>{text[BLOCK_NAME[type]] as string}</option>)}
          </ThemedSelectField>
        </label>
        <Button variant="outline" className="min-h-11" onClick={add} disabled={full} data-testid="design-layout-add">
          <Plus aria-hidden="true" className="h-4 w-4" />
          <span>{text.layoutAdd}</span>
        </Button>
      </div>
      {full && <p className="text-sm text-muted-foreground">{fillTemplate(locale, text.layoutLimit, { max: MAX_CHANNEL_LAYOUT })}</p>}
    </fieldset>
  );
}

function structuredCloneSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

interface EntryProps {
  entry: ChannelLayoutEntry;
  index: number;
  total: number;
  name: string;
  open: boolean;
  onToggle: () => void;
  onMove: (to: number, focus?: boolean) => void;
  onDuplicate: () => void;
  onRemove: () => void;
  onUpdate: (block: PageBlock, coalesce?: string) => void;
  canDuplicate: boolean;
  text: Text;
  locale: Locale;
}

function EntryCard({ entry, index, total, name, open, onToggle, onMove, onDuplicate, onRemove, onUpdate, canDuplicate, text, locale }: EntryProps) {
  const id = entryId(entry);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const style = { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.6 : 1 };
  const block = entry.kind === 'block' ? entry.block : null;
  const incomplete = block ? !isBlockComplete(block) : false;
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    onMove(index + (event.key === 'ArrowUp' ? -1 : 1), true);
  };
  const panel = `design-layout-panel-${id}`;

  return (
    <li ref={setNodeRef} style={style} className="rounded-lg border border-border bg-card text-card-foreground" data-entry={id} data-kind={entry.kind} data-testid="design-layout-entry">
      <div className="flex flex-wrap items-center gap-1 p-2">
        <button
          type="button"
          className="flex min-h-11 min-w-11 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={fill(text.layoutDrag, { name })}
          data-move-handle=""
          {...attributes}
          {...listeners}
          // Alt+↑/↓ moves at once; any other key goes to the drag sensor (Space to pick up, as before)
          onKeyDown={(event) => { onKeyDown(event); if (!event.defaultPrevented) listeners?.onKeyDown?.(event); }}
        >
          <GripVertical aria-hidden="true" className="h-5 w-5" />
        </button>
        <div className="min-w-0 flex-1 basis-40 px-1">
          <p className="own-dir truncate text-sm font-medium text-foreground" dir="auto">{name}</p>
          <p className="truncate text-xs text-muted-foreground" dir="auto">
            {entry.kind === 'section' ? text.layoutSectionHelp : incomplete ? text.layoutIncomplete : snippetOf(block!)}
          </p>
        </div>
        <div className="ms-auto flex items-center">
        <IconButton label={text.layoutMoveUp} onClick={() => onMove(index - 1)} disabled={index === 0} testId="design-layout-up"><ArrowUp className="h-4 w-4" aria-hidden="true" /></IconButton>
        <IconButton label={text.layoutMoveDown} onClick={() => onMove(index + 1)} disabled={index === total - 1} testId="design-layout-down"><ArrowDown className="h-4 w-4" aria-hidden="true" /></IconButton>
        {block && (
          <>
            <IconButton label={text.layoutEdit} onClick={onToggle} pressed={open} controls={panel} testId="design-layout-edit"><Pencil className="h-4 w-4" aria-hidden="true" /></IconButton>
            <IconButton label={text.layoutDuplicate} onClick={onDuplicate} disabled={!canDuplicate} testId="design-layout-duplicate"><Copy className="h-4 w-4" aria-hidden="true" /></IconButton>
            <IconButton label={text.layoutRemove} onClick={onRemove} testId="design-layout-remove"><Trash2 className="h-4 w-4" aria-hidden="true" /></IconButton>
          </>
        )}
        </div>
      </div>
      {block && open && (
        <div id={panel} className="space-y-3 border-t border-border p-3" data-testid="design-layout-fields">
          <BlockFields block={block} onUpdate={onUpdate} text={text} locale={locale} />
          <StyleFields block={block} onUpdate={onUpdate} text={text} />
          <div className="flex justify-end">
            <Button variant="ghost" className="min-h-11" onClick={onToggle}>{text.layoutDone}</Button>
          </div>
        </div>
      )}
    </li>
  );
}

function IconButton({ label, onClick, disabled, pressed, controls, testId, children }: { label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; controls?: string; testId: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      aria-controls={controls}
      aria-expanded={controls ? !!pressed : undefined}
      className="flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aun-disabled-icon"
      data-testid={testId}
    >
      {children}
    </button>
  );
}

function Text({ label, value, onChange, multiline, maxLength, help, invalid, dir = 'auto', testId }: {
  label: string; value: string; onChange: (v: string) => void; multiline?: boolean; maxLength?: number; help?: string; invalid?: string; dir?: 'auto' | 'ltr'; testId?: string;
}) {
  const id = React.useId();
  const describedBy = [help ? `${id}-help` : '', invalid ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
  const props = { id, value, maxLength, dir, 'aria-describedby': describedBy, 'aria-invalid': invalid ? true : undefined, 'data-testid': testId, className: field };
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-foreground">{label}</label>
      {multiline ? <textarea rows={4} {...props} onChange={(e) => onChange(e.target.value)} /> : <input type="text" {...props} onChange={(e) => onChange(e.target.value)} />}
      {help && <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p>}
      {invalid && <p id={`${id}-error`} className="text-xs text-[var(--fanous-color-error-text)]">{invalid}</p>}
    </div>
  );
}

function Choice<V extends string>({ label, value, options, onChange }: { label: string; value: V; options: { value: V; label: string }[]; onChange: (v: V) => void }) {
  const id = React.useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-foreground">{label}</label>
      <ThemedSelectField id={id} value={value} onChange={(e) => onChange(e.target.value as V)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </ThemedSelectField>
    </div>
  );
}

/** A list of small items (buttons, links, questions, highlights): add, edit, remove */
function Items<T>({ items, max, empty, render, onChange, text, label, addLabel }: {
  items: T[]; max: number; empty: () => T; render: (item: T, set: (patch: Partial<T>, field: string) => void, n: number) => React.ReactNode; onChange: (items: T[], field?: string) => void; text: Text; label: string; addLabel?: string;
}) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-foreground">{label}</p>
      {items.map((item, i) => (
        <div key={i} className="space-y-2 rounded-lg border border-border p-3" role="group" aria-label={fill(text.itemNumber, { n: String(i + 1) })}>
          {render(item, (patch, f) => onChange(items.map((x, j) => (j === i ? { ...x, ...patch } : x)), `${i}:${f}`), i)}
          <Button variant="ghost" className="min-h-11" onClick={() => onChange(items.filter((_, j) => j !== i))}>{text.removeItem}</Button>
        </div>
      ))}
      {items.length < max && <Button variant="outline" className="min-h-11" onClick={() => onChange([...items, empty()])}>{addLabel ?? text.addItem}</Button>}
    </div>
  );
}

function BlockFields({ block, onUpdate, text, locale }: { block: PageBlock; onUpdate: (b: PageBlock, coalesce?: string) => void; text: Text; locale: Locale }) {
  const set = <B extends PageBlock>(b: B, patch: Partial<B>, f?: string) => onUpdate({ ...b, ...patch } as PageBlock, f);
  const url = (u: string) => (httpsOk(u) ? undefined : text.fieldUrlInvalid);
  switch (block.type) {
    case 'hero': {
      const b = block as PageBlockOf<'hero'>;
      return (
        <>
          <Text label={text.fieldEyebrow} value={b.eyebrow} onChange={(v) => set(b, { eyebrow: v }, 'eyebrow')} maxLength={80} />
          <Text label={text.fieldTitle} value={b.title} onChange={(v) => set(b, { title: v }, 'title')} maxLength={300} testId="design-field-title" />
          <Text label={text.fieldSubtitle} value={b.subtitle} onChange={(v) => set(b, { subtitle: v }, 'subtitle')} multiline maxLength={600} />
          <Choice
            label={text.fieldBackground}
            value={b.background}
            options={[{ value: 'gradient', label: text.fieldBackgroundGradient }, { value: 'plain', label: text.fieldBackgroundPlain }, { value: 'image', label: text.fieldBackgroundImage }]}
            onChange={(v) => set(b, { background: v })}
          />
          {b.background === 'image' && (
            <>
              <ImageField label={text.fieldImage} value={imageIdOf(b.media_id)} onChange={(id) => set(b, { media_id: asMediaId(id) })} clearable={false} testId="design-field-hero-image" />
              <Text label={text.fieldAlt} value={b.alt} onChange={(v) => set(b, { alt: v }, 'alt')} maxLength={300} help={text.imagesAltHelp} />
            </>
          )}
          <Items label={text.fieldButtons} items={b.buttons} max={MAX_HERO_BUTTONS} text={text} empty={(): HeroButton => ({ label: '', url: '', variant: b.buttons.length ? 'secondary' : 'primary' })} onChange={(items, f) => set(b, { buttons: items }, f && `buttons:${f}`)}
            render={(item, setItem) => (
              <>
                <Text label={text.fieldLabel} value={item.label} onChange={(v) => setItem({ label: v }, 'label')} maxLength={80} />
                <Text label={text.fieldUrl} value={item.url} onChange={(v) => setItem({ url: v.trim() }, 'url')} dir="ltr" invalid={url(item.url)} />
              </>
            )} />
        </>
      );
    }
    case 'image': {
      const b = block as PageBlockOf<'image'>;
      return (
        <>
          <ImageField label={text.fieldImage} value={imageIdOf(b.media_id)} onChange={(id) => set(b, { media_id: asMediaId(id) })} clearable={false} testId="design-field-image" />
          <Text label={text.fieldAlt} value={b.alt} onChange={(v) => set(b, { alt: v }, 'alt')} maxLength={300} help={text.imagesAltHelp} testId="design-field-alt" />
          <Text label={text.fieldCaption} value={b.caption} onChange={(v) => set(b, { caption: v }, 'caption')} maxLength={300} />
        </>
      );
    }
    case 'gallery': {
      const b = block as PageBlockOf<'gallery'>;
      return (
        <>
          <Choice label={text.fieldColumns} value={String(b.columns) as '2' | '3' | '4'} options={(['2', '3', '4'] as const).map((v) => ({ value: v, label: formatInteger(locale, Number(v)) }))} onChange={(v) => set(b, { columns: Number(v) as 2 | 3 | 4 })} />
          <Items label={text.blockGallery} items={b.items} max={MAX_GALLERY} text={text} addLabel={text.imagesAddItem} empty={() => ({ media_id: null, alt: '', caption: '' })} onChange={(items, f) => set(b, { items }, f && `items:${f}`)}
            render={(item, setItem, n) => (
              <>
                <ImageField label={text.fieldImage} value={imageIdOf(item.media_id)} onChange={(id) => setItem({ media_id: asMediaId(id) }, 'media')} clearable={false} testId={`design-field-gallery-${n}`} />
                <Text label={text.fieldAlt} value={item.alt} onChange={(v) => setItem({ alt: v }, 'alt')} maxLength={300} />
                <Text label={text.fieldCaption} value={item.caption} onChange={(v) => setItem({ caption: v }, 'caption')} maxLength={300} />
              </>
            )} />
        </>
      );
    }
    case 'columns': {
      const b = block as PageBlockOf<'columns'>;
      return (
        <>
          <Text label={text.fieldText} value={b.text} onChange={(v) => set(b, { text: v }, 'text')} multiline maxLength={20000} help={text.fieldTextHelp} />
          <ImageField label={text.fieldImage} value={imageIdOf(b.media_id)} onChange={(id) => set(b, { media_id: asMediaId(id) })} testId="design-field-columns-image" />
          <Text label={text.fieldAlt} value={b.alt} onChange={(v) => set(b, { alt: v }, 'alt')} maxLength={300} />
          <Text label={text.fieldCaption} value={b.caption} onChange={(v) => set(b, { caption: v }, 'caption')} maxLength={300} />
          <Choice label={text.fieldImageSide} value={b.image_side} options={[{ value: 'start', label: text.fieldImageSideStart }, { value: 'end', label: text.fieldImageSideEnd }]} onChange={(v) => set(b, { image_side: v })} />
        </>
      );
    }
    case 'markdown': {
      const b = block as PageBlockOf<'markdown'>;
      return <Text label={text.fieldText} value={b.text} onChange={(v) => set(b, { text: v }, 'text')} multiline maxLength={20000} help={text.fieldTextHelp} testId="design-field-text" />;
    }
    case 'cardgrid': {
      const b = block as PageBlockOf<'cardgrid'>;
      return (
        <>
          <Text label={text.fieldHeading} value={b.heading} onChange={(v) => set(b, { heading: v }, 'heading')} maxLength={300} />
          <Text label={text.fieldIntro} value={b.intro} onChange={(v) => set(b, { intro: v }, 'intro')} multiline maxLength={600} />
          <Items label={text.blockCardgrid} items={b.items} max={MAX_CARD_ITEMS} text={text} empty={() => ({ media_id: null, alt: '', title: '', text: '', label: '', url: '' })} onChange={(items, f) => set(b, { items }, f && `items:${f}`)}
            render={(item, setItem) => (
              <>
                <ImageField label={text.fieldImage} value={imageIdOf(item.media_id)} onChange={(id) => setItem({ media_id: asMediaId(id) }, 'media')} testId="design-field-card-image" />
                <Text label={text.fieldCardTitle} value={item.title} onChange={(v) => setItem({ title: v }, 'title')} maxLength={300} />
                <Text label={text.fieldText} value={item.text} onChange={(v) => setItem({ text: v }, 'text')} multiline maxLength={600} />
                <Text label={text.fieldLabel} value={item.label} onChange={(v) => setItem({ label: v }, 'label')} maxLength={80} />
                <Text label={text.fieldUrl} value={item.url} onChange={(v) => setItem({ url: v.trim() }, 'url')} dir="ltr" invalid={url(item.url)} />
              </>
            )} />
        </>
      );
    }
    case 'cta': {
      const b = block as PageBlockOf<'cta'>;
      return (
        <>
          <Text label={text.fieldHeading} value={b.heading} onChange={(v) => set(b, { heading: v }, 'heading')} maxLength={300} />
          <Text label={text.fieldText} value={b.text} onChange={(v) => set(b, { text: v }, 'text')} multiline maxLength={600} />
          <Text label={text.fieldLabel} value={b.label} onChange={(v) => set(b, { label: v }, 'label')} maxLength={80} testId="design-field-label" />
          <Text label={text.fieldUrl} value={b.url} onChange={(v) => set(b, { url: v.trim() }, 'url')} dir="ltr" invalid={url(b.url)} testId="design-field-url" />
        </>
      );
    }
    case 'quote': {
      const b = block as PageBlockOf<'quote'>;
      return (
        <>
          <Choice label={text.fieldKind} value={b.variant} options={[{ value: 'quote', label: text.fieldVariantQuote }, { value: 'callout', label: text.fieldVariantCallout }]} onChange={(v) => set(b, { variant: v })} />
          <Text label={text.fieldText} value={b.text} onChange={(v) => set(b, { text: v }, 'text')} multiline maxLength={2000} testId="design-field-text" />
          <Text label={text.fieldCite} value={b.cite} onChange={(v) => set(b, { cite: v }, 'cite')} maxLength={300} />
        </>
      );
    }
    case 'faq': {
      const b = block as PageBlockOf<'faq'>;
      return (
        <>
          <Text label={text.fieldHeading} value={b.heading} onChange={(v) => set(b, { heading: v }, 'heading')} maxLength={300} />
          <Items label={text.blockFaq} items={b.items} max={MAX_FAQ} text={text} empty={() => ({ q: '', a: '' })} onChange={(items, f) => set(b, { items }, f && `items:${f}`)}
            render={(item, setItem) => (
              <>
                <Text label={text.fieldQuestion} value={item.q} onChange={(v) => setItem({ q: v }, 'q')} maxLength={300} />
                <Text label={text.fieldAnswer} value={item.a} onChange={(v) => setItem({ a: v }, 'a')} multiline maxLength={3000} />
              </>
            )} />
        </>
      );
    }
    case 'stats': {
      const b = block as PageBlockOf<'stats'>;
      return (
        <>
          <Text label={text.fieldHeading} value={b.heading} onChange={(v) => set(b, { heading: v }, 'heading')} maxLength={300} />
          <Items label={text.blockStats} items={b.items} max={MAX_STATS} text={text} empty={(): StatItem => ({ value: '', label: '', text: '', icon: '' })} onChange={(items, f) => set(b, { items }, f && `items:${f}`)}
            render={(item, setItem) => (
              <>
                <Text label={text.fieldValue} value={item.value} onChange={(v) => setItem({ value: v }, 'value')} maxLength={24} />
                <Text label={text.fieldStatLabel} value={item.label} onChange={(v) => setItem({ label: v }, 'label')} maxLength={80} />
                <Text label={text.fieldText} value={item.text} onChange={(v) => setItem({ text: v }, 'text')} multiline maxLength={600} />
              </>
            )} />
        </>
      );
    }
    case 'video': {
      const b = block as PageBlockOf<'video'>;
      return <FeaturedFields block={b} onUpdate={onUpdate} text={text} />;
    }
    case 'divider': {
      const b = block as PageBlockOf<'divider'>;
      return <Choice label={text.fieldDividerKind} value={b.style_kind} options={[{ value: 'line', label: text.fieldDividerLine }, { value: 'space', label: text.fieldDividerSpace }]} onChange={(v) => set(b, { style_kind: v })} />;
    }
    default:
      return null;
  }
}

function FeaturedFields({ block: b, onUpdate, text }: { block: PageBlockOf<'video'>; onUpdate: (b: PageBlock, coalesce?: string) => void; text: Text }) {
  const [raw, setRaw] = useState(b.ref_id);
  const parsed = raw.trim() ? parseFeatured(raw) : null;
  return (
    <>
      <Choice label={text.fieldKind} value={b.kind} options={[{ value: 'video', label: text.fieldKindVideo }, { value: 'playlist', label: text.fieldKindPlaylist }]} onChange={(v) => onUpdate({ ...b, kind: v })} />
      <Text
        label={text.fieldRef}
        value={raw}
        dir="ltr"
        help={text.fieldRefHelp}
        invalid={raw.trim() && !parsed ? text.fieldUrlInvalid : undefined}
        testId="design-field-ref"
        onChange={(v) => {
          setRaw(v);
          const p = v.trim() ? parseFeatured(v) : { id: '' };
          if (p) onUpdate({ ...b, ref_id: p.id, ...(p.kind ? { kind: p.kind } : {}) }, 'ref');
        }}
      />
      <Text label={text.fieldCaption} value={b.caption} onChange={(v) => onUpdate({ ...b, caption: v }, 'caption')} maxLength={300} />
    </>
  );
}

function StyleFields({ block, onUpdate, text }: { block: PageBlock; onUpdate: (b: PageBlock) => void; text: Text }) {
  const offered = STYLE_OPTIONS[block.type];
  const st: BlockStyle = block.appearance ?? DEFAULT_STYLE[block.type];
  const set = (patch: Partial<BlockStyle>) => onUpdate({ ...block, appearance: { ...st, ...patch } } as PageBlock);
  const label = (prefix: string, v: string) => text[`${prefix}${v.charAt(0).toUpperCase()}${v.slice(1)}` as keyof Text] as string;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {offered.includes('align') && <Choice label={text.styleAlign} value={st.align} options={ALIGNS.map((v) => ({ value: v, label: label('styleAlign', v) }))} onChange={(v) => set({ align: v })} />}
      {offered.includes('width') && <Choice label={text.styleWidth} value={st.width} options={WIDTHS.map((v) => ({ value: v, label: label('styleWidth', v) }))} onChange={(v) => set({ width: v })} />}
      {offered.includes('tone') && <Choice label={text.styleTone} value={st.tone} options={TONES.map((v) => ({ value: v, label: label('styleTone', v) }))} onChange={(v) => set({ tone: v })} />}
      {offered.includes('space') && <Choice label={text.styleSpace} value={st.space} options={SPACES.map((v) => ({ value: v, label: label('styleSpace', v.toUpperCase()) }))} onChange={(v) => set({ space: v })} />}
    </div>
  );
}
