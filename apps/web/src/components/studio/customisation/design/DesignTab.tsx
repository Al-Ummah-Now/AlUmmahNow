'use client';

/**
 * Studio › Customization › Design (wiki AUN-CHANNEL-DESIGN §9).
 *
 * - Without the entitlement: what the Upgrade page offers (Upgrade, Request a tier, or nothing).
 * - Theme, light and dark, theme colour, the page's colour palette (with its readability worked out
 *   live), the page look (corners, surfaces), a background image, the channel's image library, the
 *   Home layout and fonts. Every change is saved as the draft (debounced,
 *   with the draft's etag; a stale write says so) and kept on an undo stack (Undo, Ctrl+Z / ⌘Z).
 * - The preview shows each enabled mode, painted by the same derivation the publish job runs.
 * - Publish queues the job and follows it; the toast offers Undo publish for 10 seconds.
 * - History lists the published versions with Restore.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Undo2 } from 'lucide-react';
import {
  CHANNEL_DESIGN_CORNERS, CHANNEL_DESIGN_FONT_IDS, CHANNEL_DESIGN_HEX_EXAMPLE, CHANNEL_DESIGN_PICKER_START, CHANNEL_DESIGN_SURFACES, DEFAULT_CHANNEL_DESIGN, collectChannelDesignImageIds, dateTimeFormat, formatInteger,
  type ChannelDesignCorners, type ChannelDesignFont, type ChannelDesignInput, type ChannelDesignModes, type ChannelDesignStudioView, type ChannelDesignStyle, type ChannelDesignSurfaces,
  type ChannelDesignThemeOption, type ChannelLayoutEntry, type PublishedChannelDesign,
} from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { OptionCard } from '@/components/ui/OptionCard';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useLanguage } from '@/hooks/useLanguage';
import { getBrandKit } from '@/lib/studio/brand-client';
import { DesignRequestError, getDesignJob, getDesignStudio, publishDesign, restoreDesign, saveDesignDraft, type DesignImage } from '@/lib/studio/design-client';
import { showUndoToast } from '@/lib/undo-toast';
import { DesignPreview, useDesignDerivation } from './DesignPreview';
import { PaletteEditor } from './PaletteEditor';
import { BackdropEditor, cleanBackdrop } from './BackdropEditor';
import { ImageLibrary } from './ImageLibrary';
import { DesignImagesProvider } from './ImagePicker';
import { LayoutEditor, shownLayout, useEntryNames } from './LayoutEditor';
import { listChannelSectionsPopulated } from '@/lib/api/channel-sections';
import type { PopulatedChannelSection } from '@/components/ChannelSections/sectionData';

const SAVE_DELAY_MS = 700;
/** Typing in one field within this long is one undo step */
const COALESCE_MS = 1500;
const JOB_POLL_MS = 1500;
const JOB_POLL_LIMIT = 60;
const HEX = /^#[0-9a-fA-F]{6}$/;

type SaveState = 'idle' | 'saving' | 'saved' | 'failed' | 'conflict';
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
const json = (v: unknown) => JSON.stringify(v ?? null);
const sameDesign = (a: ChannelDesignInput | null | undefined, b: ChannelDesignInput | null | undefined) =>
  !!a && !!b && a.themeRef === b.themeRef && a.modes === b.modes && a.accent === b.accent && a.font === b.font && json(a.layout) === json(b.layout)
  && json(a.palette) === json(b.palette) && json(a.style) === json(b.style) && json(a.backdrop) === json(b.backdrop);

type Backdrop = ChannelDesignInput['backdrop'];
type Mode = 'light' | 'dark';

/**
 * The background image as publish stores it: each mode at the strength its text stays readable at, and a
 * mode where no strength is readable left out (the publish job's clampedBackdrop). Without the derivation
 * yet (the theme library still loading): null, so the comparison below is lenient instead.
 */
export function effectiveBackdrop(backdrop: Backdrop, opacity: Partial<Record<Mode, number>> | null): Backdrop {
  const clean = cleanBackdrop(backdrop);
  if (!clean || !opacity) return clean;
  const out: NonNullable<Backdrop> = {};
  for (const mode of ['light', 'dark'] as const) {
    const image = clean[mode];
    if (!image) continue;
    const o = opacity[mode];
    if (o === undefined) out[mode] = image;
    else if (o > 0) out[mode] = { ...image, opacity: o };
  }
  return out.light || out.dark ? out : null;
}

/** What publish stored about the background: the image per mode, each mode's checked strength, the modes it moved. */
export type PublishedBackdrop = Pick<PublishedChannelDesign, 'backdrop' | 'vars' | 'clamped'>;

/**
 * Whether the published background is what publishing the draft would store: the draft's strength as
 * publish lowers or drops it, so a lowered strength never reads as "Unpublished changes".
 *
 * Without the derivation (still loading, or the theme couldn't be loaded), what publish stored decides:
 * a mode it dropped matches only where its strength was stored as 0, and a lower stored strength only
 * where publish marked the mode as moved. Anything else (a new image, a stronger one) is a change.
 */
export function sameBackdrop(published: PublishedBackdrop, draft: Backdrop, opacity: Partial<Record<Mode, number>> | null): boolean {
  const a = cleanBackdrop(published.backdrop);
  const b = effectiveBackdrop(draft, opacity);
  return (['light', 'dark'] as const).every((mode) => {
    const p = a?.[mode];
    const d = b?.[mode];
    if (!p && !d) return true;
    if (!p) return !opacity && published.vars?.[mode]?.['--aun-channel-backdrop-opacity'] === '0';
    if (!d) return false;
    const sameImage = p.imageId === d.imageId && p.fit === d.fit && (p.position ?? 'center') === (d.position ?? 'center');
    if (!sameImage) return false;
    if (Math.abs(p.opacity - d.opacity) < 0.005) return true;
    return !opacity && p.opacity < d.opacity && (published.clamped ?? []).includes(mode);
  });
}

/** Whether the draft, once published, would be the published design (the background as publish stores it). */
export const publishedMatches = (published: PublishedChannelDesign, draft: ChannelDesignInput, opacity: Partial<Record<Mode, number>> | null) =>
  sameDesign({ ...published, backdrop: null }, { ...draft, backdrop: null }) && sameBackdrop(published, draft.backdrop, opacity);
const IMAGES_FILE_INPUT = 'design-images-file-input';

/** The look without unset parts; null when it is all the theme's. */
const cleanStyle = (style: ChannelDesignStyle): ChannelDesignStyle | null =>
  style.corners || style.surfaces ? { ...(style.corners ? { corners: style.corners } : {}), ...(style.surfaces ? { surfaces: style.surfaces } : {}) } : null;

/** The draft without any use of a deleted image (its background modes and its blocks' ids are cleared). */
function withoutImage(draft: ChannelDesignInput, id: string): ChannelDesignInput {
  const drop = <T extends { media_id?: unknown }>(x: T): T => (x.media_id === id ? { ...x, media_id: null } : x);
  const layout = draft.layout?.map((e): ChannelLayoutEntry => {
    if (e.kind !== 'block') return e;
    const b = drop(e.block as typeof e.block & { media_id?: unknown; items?: { media_id?: unknown }[] });
    return { kind: 'block', block: (Array.isArray(b.items) ? { ...b, items: b.items.map(drop) } : b) as typeof e.block };
  }) ?? null;
  const keep = (image: NonNullable<Backdrop>['light']) => (image && image.imageId !== id ? image : undefined);
  const backdrop = draft.backdrop ? cleanBackdrop({ light: keep(draft.backdrop.light), dark: keep(draft.backdrop.dark) }) : draft.backdrop;
  return { ...draft, layout, ...(draft.backdrop !== undefined ? { backdrop } : {}) };
}

export function DesignTab({ channelId, channelName = '' }: { channelId: string; channelName?: string }) {
  const { t, lang } = useLanguage();
  const text = t.studio.design;
  const locale = lang === 'ar' ? 'ar' : 'en';
  const { confirm, dialog: confirmDialog } = useConfirm();

  const [view, setView] = useState<ChannelDesignStudioView | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [draft, setDraft] = useState<ChannelDesignInput | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [invalid, setInvalid] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [brand, setBrand] = useState<{ primary: string; secondary: string } | null>(null);
  const [hexInput, setHexInput] = useState('');
  const [undoStack, setUndoStackState] = useState<ChannelDesignInput[]>([]);
  const [sections, setSections] = useState<PopulatedChannelSection[] | null>(null);
  const [images, setImages] = useState<DesignImage[]>([]);
  const lastEdit = useRef<{ key: string; at: number } | null>(null);
  const entryName = useEntryNames(sections, text, locale);

  // The latest draft and undo steps, read outside the render (state updaters stay free of side effects)
  const draftRef = useRef<ChannelDesignInput | null>(null);
  const undoRef = useRef<ChannelDesignInput[]>([]);
  const putDraft = useCallback((next: ChannelDesignInput | null) => { draftRef.current = next; setDraft(next); }, []);
  const setUndoStack = useCallback((next: ChannelDesignInput[]) => { undoRef.current = next; setUndoStackState(next); }, []);

  const etag = useRef<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saving = useRef<Promise<void>>(Promise.resolve());
  const pendingSave = useRef(false);

  const load = useCallback(async () => {
    setLoadState('loading');
    try {
      const next = await getDesignStudio(channelId);
      setView(next);
      putDraft(next.draft);
      setImages((next.images ?? []) as DesignImage[]);
      setHexInput(next.draft.accent ?? '');
      etag.current = next.draftEtag;
      setSaveState('idle');
      setUndoStack([]);
      setLoadState('ready');
    } catch {
      setLoadState('error');
    }
  }, [channelId, putDraft, setUndoStack]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!view?.entitled) return;
    const controller = new AbortController();
    getBrandKit(channelId, controller.signal)
      .then(({ kit }) => setBrand({ primary: kit.colors.primary, secondary: kit.colors.secondary }))
      .catch(() => undefined);
    return () => controller.abort();
  }, [channelId, view?.entitled]);

  // The channel's sections, for the layout (their names, and the order without a layout)
  useEffect(() => {
    if (!view?.entitled) return;
    let cancelled = false;
    listChannelSectionsPopulated(channelId)
      .then((list) => { if (!cancelled) setSections((list as PopulatedChannelSection[] | null) ?? []); })
      .catch(() => { if (!cancelled) setSections([]); });
    return () => { cancelled = true; };
  }, [channelId, view?.entitled]);

  const save = useCallback((next: ChannelDesignInput) => {
    pendingSave.current = true;
    saving.current = saving.current.then(async () => {
      setSaveState('saving');
      try {
        const out = await saveDesignDraft(channelId, next, etag.current);
        etag.current = out.etag;
        setInvalid(null);
        setSaveState('saved');
      } catch (error) {
        if (error instanceof DesignRequestError && error.status === 409) setSaveState('conflict');
        else if (error instanceof DesignRequestError && error.status === 400) { setInvalid(error.field ?? error.code); setSaveState('failed'); }
        else if (error instanceof DesignRequestError && error.code === 'channel_design_not_in_tier') void load();
        else setSaveState('failed');
      } finally {
        pendingSave.current = false;
      }
    });
  }, [channelId, load]);

  const change = useCallback((patch: Partial<ChannelDesignInput>, opts: { undo?: boolean; coalesce?: string } = {}) => {
    const now = Date.now();
    const same = !!opts.coalesce && lastEdit.current?.key === opts.coalesce && now - lastEdit.current.at < COALESCE_MS;
    lastEdit.current = opts.coalesce ? { key: opts.coalesce, at: now } : null;
    const current = draftRef.current;
    if (!current) return;
    const next = { ...current, ...patch };
    if (sameDesign(current, next)) return;
    if (opts.undo !== false && !same) setUndoStack([...undoRef.current.slice(-49), current]);
    putDraft(next);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => save(next), SAVE_DELAY_MS);
  }, [putDraft, save, setUndoStack]);

  const undo = useCallback(() => {
    const stack = undoRef.current;
    const previous = stack[stack.length - 1];
    if (!previous) return;
    setUndoStack(stack.slice(0, -1));
    // The whole previous draft: a v2 field it didn't have yet (palette, look, background) goes too
    change({ palette: null, style: null, backdrop: null, ...previous }, { undo: false });
    setHexInput(previous.accent ?? '');
  }, [change, setUndoStack]);

  // Ctrl+Z / ⌘Z outside text fields (a text field keeps its own undo)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.key.toLowerCase() !== 'z') return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'text' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      event.preventDefault();
      undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo]);

  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); }, []);

  /** Waits for the pending save (debounced or running), so Publish sends the draft on screen. */
  const flush = useCallback(async () => {
    if (saveTimer.current && draft) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
      save(draft);
    }
    await saving.current;
  }, [draft, save]);

  const followJob = useCallback(async (jobId: string) => {
    for (let i = 0; i < JOB_POLL_LIMIT; i++) {
      const job = await getDesignJob(channelId, jobId);
      if (job.status === 'succeeded') return job;
      if (job.status === 'failed' || job.status === 'cancelled') throw new Error(job.error ?? 'failed');
      await new Promise((r) => setTimeout(r, JOB_POLL_MS));
    }
    throw new Error('timeout');
  }, [channelId]);

  const runRestore = useCallback(async (version: number) => {
    const job = await restoreDesign(channelId, version, crypto.randomUUID());
    await followJob(job.id);
    await load();
  }, [channelId, followJob, load]);

  const publish = useCallback(async () => {
    setPublishing(true);
    setPublishError(null);
    const before = view?.published?.version ?? null;
    try {
      await flush();
      // Nothing saved yet (the default, or the published design as it is): save it first, so the job has a draft
      if (!etag.current && draft) {
        save(draft);
        await saving.current;
      }
      if (!etag.current) throw new Error('no_draft');
      const job = await publishDesign(channelId, etag.current, crypto.randomUUID());
      await followJob(job.id);
      await load();
      showUndoToast({
        message: text.published,
        dismissLabel: text.dismiss,
        testId: 'design-published-toast',
        ...(before !== null ? { undo: { label: text.undoPublish, busyLabel: text.undoing, failedMessage: text.undoFailed, run: () => runRestore(before) } } : {}),
      });
    } catch (error) {
      if (error instanceof DesignRequestError && error.status === 409) setSaveState('conflict');
      else setPublishError(error instanceof DesignRequestError && error.code === 'channel_design_not_in_tier' ? text.notInTier : text.publishFailed);
    } finally {
      setPublishing(false);
    }
  }, [channelId, draft, flush, followJob, load, runRestore, save, text, view?.published?.version]);

  const restore = useCallback(async (version: number) => {
    const versionText = formatInteger(locale, version);
    const ok = await confirm({ title: fill(text.restoreTitle, { version: versionText }), description: text.restoreBody, confirmLabel: text.restore, danger: false, testId: 'design-restore-confirm' });
    if (!ok) return;
    setPublishing(true);
    setPublishError(null);
    try {
      await runRestore(version);
    } catch {
      setPublishError(text.publishFailed);
    } finally {
      setPublishing(false);
    }
  }, [confirm, locale, runRestore, text]);

  const themes = view?.themes ?? [];
  const derivedTheme: ChannelDesignThemeOption | null = useMemo(() => {
    if (!draft) return null;
    if (draft.themeRef) return themes.find((o) => o.ref === draft.themeRef) ?? null;
    // The site's theme: what Studio itself is shown in (html[data-theme])
    const siteId = typeof document === 'undefined' ? null : document.documentElement.dataset.siteTheme || document.documentElement.dataset.theme || null;
    return themes.find((o) => o.id === siteId) ?? themes.find((o) => o.builtIn) ?? null;
  }, [draft, themes]);
  // What the publish job will derive (the preview, the palette's readability and the image's strength)
  const derived = useDesignDerivation(draft ?? DEFAULT_CHANNEL_DESIGN, derivedTheme);
  // In use: by the draft, or by the design visitors see now (deleting it would take it off the page)
  const inUse = useMemo(
    () => new Set([...(draft ? collectChannelDesignImageIds(draft) : []), ...(view?.published ? collectChannelDesignImageIds(view.published) : [])]),
    [draft, view?.published],
  );

  // A deleted image: the draft (and the undo steps) stop naming it, so the next save stays valid
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const onImagesChange = useCallback((update: (list: DesignImage[]) => DesignImage[]) => {
    const list = imagesRef.current;
    const next = update(list);
    imagesRef.current = next;
    setImages(next);
    const gone = list.filter((i) => !next.some((n) => n.id === i.id)).map((i) => i.id);
    if (!gone.length) return;
    const strip = (d: ChannelDesignInput) => gone.reduce(withoutImage, d);
    setUndoStack(undoRef.current.map(strip));
    const current = draftRef.current;
    if (!current) return;
    const stripped = strip(current);
    if (sameDesign(current, stripped)) return;
    putDraft(stripped);
    // Saved straight away (not debounced): leaving now must not leave the draft naming a deleted image
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    save(stripped);
  }, [putDraft, save, setUndoStack]);

  const goToUpload = useCallback(() => {
    const input = document.getElementById(IMAGES_FILE_INPUT);
    input?.scrollIntoView({ block: 'center', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    input?.focus();
  }, []);

  if (loadState === 'loading' && !view) return <div className="h-64 animate-pulse rounded-xl bg-muted" data-testid="design-loading" aria-busy="true" />;
  if (loadState === 'error' || !view || !draft) {
    return (
      <div className="space-y-3" role="alert" data-testid="design-load-failed">
        <p className="text-sm text-foreground">{text.loadFailed}</p>
        <Button variant="outline" onClick={() => void load()}>{text.retry}</Button>
      </div>
    );
  }

  if (!view.entitled) {
    return (
      <section className="max-w-2xl space-y-4 rounded-xl border border-border bg-card p-6" data-testid="design-upsell" data-upgrade={view.upgrade}>
        <h2 className="text-lg font-semibold text-foreground">{text.upsellTitle}</h2>
        <p className="text-sm text-muted-foreground">{text.upsellBody}</p>
        {view.upgrade === 'closed' ? (
          <p className="text-sm text-muted-foreground" data-testid="design-upsell-closed">{text.upsellClosed}</p>
        ) : (
          <Button asChild>
            <Link href={`/${locale}/upgrade`} data-testid="design-upsell-action">{view.upgrade === 'pay' ? text.upsellPay : text.upsellRequest}</Link>
          </Button>
        )}
      </section>
    );
  }

  const published = view.published;
  const dirty = !published ? true : !publishedMatches(published, draft, derived?.design.backdropOpacity ?? null);
  const status = saveState === 'saving' ? text.saving : saveState === 'failed' ? (invalid ? fill(text.invalid, { field: invalid }) : text.saveFailed) : !published ? text.neverPublished : dirty ? text.unpublished : text.upToDate;
  const hexValid = HEX.test(hexInput);
  const brandColours = brand ? [{ label: text.colourBrandPrimary, value: brand.primary }, { label: text.colourBrandSecondary, value: brand.secondary }].filter((b) => HEX.test(b.value)) : [];
  const fontLabel: Record<ChannelDesignFont, { title: string; help?: string }> = {
    theme: { title: text.fontTheme },
    kufi: { title: text.fontKufi, help: text.fontKufiHelp },
    naskh: { title: text.fontNaskh, help: text.fontNaskhHelp },
  };
  const enabledModes: ('light' | 'dark')[] = draft.modes === 'both' ? ['light', 'dark'] : [draft.modes];
  const style = draft.style ?? {};
  const cornerLabel: Record<ChannelDesignCorners, string> = { sharp: text.lookCornersSharp, rounded: text.lookCornersRounded, pill: text.lookCornersPill };
  const surfaceLabel: Record<ChannelDesignSurfaces, { title: string; help: string }> = {
    solid: { title: text.lookSurfacesSolid, help: text.lookSurfacesSolidHelp },
    tinted: { title: text.lookSurfacesTinted, help: text.lookSurfacesTintedHelp },
    glass: { title: text.lookSurfacesGlass, help: text.lookSurfacesGlassHelp },
  };
  const modeOptions: { id: ChannelDesignModes; title: string; help?: string }[] = [
    { id: 'both', title: text.modesBoth, help: text.modesBothHelp },
    { id: 'light', title: text.modesLight },
    { id: 'dark', title: text.modesDark },
  ];

  return (
    <div className="max-w-5xl space-y-8 pb-24" data-testid="studio-design">
      {confirmDialog}
      <header className="space-y-1">
        <h2 className="text-lg font-semibold text-foreground">{text.heading}</h2>
        <p className="text-sm text-muted-foreground">{text.intro}</p>
      </header>

      {saveState === 'conflict' && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4 text-sm" data-testid="design-conflict">
          <span>{text.conflict}</span>
          <Button variant="outline" onClick={() => void load()}>{text.reload}</Button>
        </div>
      )}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-8">
          <fieldset className="space-y-3" data-testid="design-theme">
            <legend className="text-base font-semibold text-foreground">{text.themeHeading}</legend>
            <p className="text-sm text-muted-foreground">{text.themeHelp}</p>
            <div className="grid gap-2 sm:grid-cols-2">
              <OptionCard name="design-theme" value="" checked={draft.themeRef === null} onSelect={() => change({ themeRef: null })} title={text.themePlatform} help={text.themePlatformHelp} inputTestId="design-theme-platform" />
              {themes.map((o) => (
                <OptionCard key={o.ref} name="design-theme" value={o.ref} checked={draft.themeRef === o.ref} onSelect={() => change({ themeRef: o.ref })} title={o.name[locale]} help={o.builtIn ? undefined : text.themeInstalled} inputTestId={`design-theme-${o.id}`} />
              ))}
            </div>
          </fieldset>

          <fieldset className="space-y-3" data-testid="design-modes">
            <legend className="text-base font-semibold text-foreground">{text.modesHeading}</legend>
            <p className="text-sm text-muted-foreground">{text.modesHelp}</p>
            <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-1 2xl:grid-cols-3">
              {modeOptions.map((m) => (
                <OptionCard key={m.id} name="design-modes" value={m.id} checked={draft.modes === m.id} onSelect={() => change({ modes: m.id })} title={m.title} help={m.help} inputTestId={`design-modes-${m.id}`} />
              ))}
            </div>
          </fieldset>

          <fieldset className="space-y-3" data-testid="design-colour">
            <legend className="text-base font-semibold text-foreground">{text.colourHeading}</legend>
            <p className="text-sm text-muted-foreground">{text.colourHelp}</p>
            {brandColours.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm font-medium text-foreground">{text.colourFromBrand}</p>
                <div className="flex flex-wrap gap-2">
                  {brandColours.map((b) => (
                    <button
                      key={b.label}
                      type="button"
                      onClick={() => { change({ accent: b.value.toLowerCase() }); setHexInput(b.value.toLowerCase()); }}
                      aria-pressed={draft.accent === b.value.toLowerCase()}
                      className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-[var(--fanous-color-primary-edge)]"
                      data-testid="design-brand-colour"
                    >
                      <span className="h-5 w-5 rounded-full border border-border" style={{ background: b.value }} aria-hidden="true" />
                      {b.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-sm font-medium text-foreground">
                {text.colourCustom}
                <input
                  type="color"
                  value={HEX.test(draft.accent ?? '') ? draft.accent! : CHANNEL_DESIGN_PICKER_START}
                  onChange={(e) => { change({ accent: e.target.value.toLowerCase() }); setHexInput(e.target.value.toLowerCase()); }}
                  className="h-11 w-16 cursor-pointer rounded-lg border border-border bg-background p-1"
                  data-testid="design-colour-picker"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm font-medium text-foreground">
                {text.colourHex}
                <input
                  type="text"
                  dir="ltr"
                  inputMode="text"
                  value={hexInput}
                  placeholder={CHANNEL_DESIGN_HEX_EXAMPLE}
                  maxLength={7}
                  aria-invalid={hexInput !== '' && !hexValid}
                  aria-describedby={hexInput !== '' && !hexValid ? 'design-hex-error' : undefined}
                  onChange={(e) => {
                    const value = e.target.value.trim();
                    setHexInput(value);
                    if (HEX.test(value)) change({ accent: value.toLowerCase() });
                  }}
                  className="h-11 w-28 rounded-lg border border-border bg-background px-3 font-mono text-sm"
                  data-testid="design-colour-hex"
                />
              </label>
              <Button variant="ghost" onClick={() => { change({ accent: null }); setHexInput(''); }} disabled={draft.accent === null} data-testid="design-colour-none">{text.colourNone}</Button>
            </div>
            {hexInput !== '' && !hexValid && <p id="design-hex-error" className="text-sm text-[var(--fanous-color-error-text)]">{text.colourHexInvalid}</p>}
          </fieldset>

          <PaletteEditor palette={draft.palette} modes={enabledModes} onChange={(palette, coalesce) => change({ palette }, { coalesce })} brand={brand} derived={derived} text={text} locale={locale} />

          <fieldset className="space-y-3" data-testid="design-look">
            <legend className="text-base font-semibold text-foreground">{text.lookHeading}</legend>
            <p className="text-sm text-muted-foreground">{text.lookHelp}</p>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">{text.lookCorners}</legend>
              <div className="grid gap-2 sm:grid-cols-2 2xl:grid-cols-4">
                <OptionCard name="design-corners" value="" checked={!style.corners} onSelect={() => change({ style: cleanStyle({ ...style, corners: null }) })} title={text.lookCornersTheme} inputTestId="design-corners-theme" />
                {CHANNEL_DESIGN_CORNERS.map((id) => (
                  <OptionCard key={id} name="design-corners" value={id} checked={style.corners === id} onSelect={() => change({ style: cleanStyle({ ...style, corners: id }) })} title={cornerLabel[id]} inputTestId={`design-corners-${id}`} />
                ))}
              </div>
            </fieldset>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">{text.lookSurfaces}</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <OptionCard name="design-surfaces" value="" checked={!style.surfaces} onSelect={() => change({ style: cleanStyle({ ...style, surfaces: null }) })} title={text.lookSurfacesTheme} inputTestId="design-surfaces-theme" />
                {CHANNEL_DESIGN_SURFACES.map((id) => (
                  <OptionCard key={id} name="design-surfaces" value={id} checked={style.surfaces === id} onSelect={() => change({ style: cleanStyle({ ...style, surfaces: id }) })} title={surfaceLabel[id].title} help={surfaceLabel[id].help} inputTestId={`design-surfaces-${id}`} />
                ))}
              </div>
            </fieldset>
          </fieldset>

          <DesignImagesProvider value={{ images, text, locale }}>
            <BackdropEditor backdrop={draft.backdrop} modes={enabledModes} onChange={(backdrop, coalesce) => change({ backdrop }, { coalesce })} images={images} derived={derived} text={text} locale={locale} onUpload={goToUpload} />

            <ImageLibrary channelId={channelId} images={images} onImagesChange={onImagesChange} inUse={inUse} confirm={confirm} text={text} locale={locale} fileInputId={IMAGES_FILE_INPUT} />

            <LayoutEditor layout={draft.layout} sections={sections} onChange={(layout, coalesce) => change({ layout }, { coalesce })} text={text} locale={locale} />
          </DesignImagesProvider>

          <fieldset className="space-y-3" data-testid="design-font">
            <legend className="text-base font-semibold text-foreground">{text.fontHeading}</legend>
            <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-1 2xl:grid-cols-3">
              {CHANNEL_DESIGN_FONT_IDS.map((id) => (
                <OptionCard key={id} name="design-font" value={id} checked={draft.font === id} onSelect={() => change({ font: id })} title={fontLabel[id].title} help={fontLabel[id].help} inputTestId={`design-font-${id}`} />
              ))}
            </div>
          </fieldset>

          <p className="text-xs text-muted-foreground">{text.accessibilityNote}</p>
        </div>

        <div className="min-w-0 space-y-8">
          <DesignPreview draft={draft} derived={derived} theme={derivedTheme} channelName={channelName} text={text} lang={locale} home={shownLayout(draft.layout, sections ?? []).map(entryName)} images={images} />

          <section aria-labelledby="design-history-heading" className="space-y-3" data-testid="design-history">
            <h2 id="design-history-heading" className="text-base font-semibold text-foreground">{text.historyHeading}</h2>
            {view.history.length === 0 ? (
              <p className="text-sm text-muted-foreground">{text.historyEmpty}</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {view.history.map((h) => (
                  <li key={h.version} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                    <span className="min-w-0">
                      <span className="font-medium text-foreground">{fill(text.historyVersion, { version: formatInteger(locale, h.version) })}</span>{' '}
                      <time dateTime={h.publishedAt} className="text-muted-foreground">{dateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(h.publishedAt))}</time>
                    </span>
                    {h.version === published?.version ? (
                      <span className="text-xs font-medium text-muted-foreground">{text.historyCurrent}</span>
                    ) : (
                      <Button variant="outline" size="sm" className="min-h-11" disabled={publishing} onClick={() => void restore(h.version)} data-testid={`design-restore-${h.version}`}>{text.restore}</Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      <div className="sticky bottom-(--tabbar-space) z-40 -mx-4 flex flex-wrap items-center justify-between gap-3 border-t border-border bg-background/95 px-4 pt-3 pb-[calc(0.75rem+var(--bottom-inset))] backdrop-blur" data-save-bar="" data-testid="design-bar">
        <p className="min-w-0 text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="design-status">{publishing ? text.publishing : status}</p>
        {publishError && <p role="alert" className="w-full text-sm text-[var(--fanous-color-error-text)] sm:w-auto" data-testid="design-publish-error">{publishError}</p>}
        <div className="flex items-center gap-2">
          <Button variant="ghost" onClick={undo} disabled={undoStack.length === 0 || publishing} aria-label={text.undoChange} data-testid="design-undo">
            <Undo2 aria-hidden="true" className="h-4 w-4" />
            <span>{text.undo}</span>
          </Button>
          <Button onClick={() => void publish()} disabled={publishing || saveState === 'conflict' || (!dirty && !pendingSave.current)} data-testid="design-publish">
            {publishing ? text.publishing : text.publish}
          </Button>
        </div>
      </div>
    </div>
  );
}
