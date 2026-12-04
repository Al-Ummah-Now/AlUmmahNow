'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronDown, Download, Plus, Trash2 } from 'lucide-react';
import { formatBytes, formatInteger, type StudioTranslations } from '@al-ummah/shared-types';
import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { useLanguage } from '@/hooks/useLanguage';
import { reportError } from '@/lib/errors/reporter';
import {
  fetchStudioAsset, getBrandKit, listStudioAssets, removeStudioAsset, saveBrandKit,
  StudioBrandError, uploadStudioAsset, type BrandKit, type StudioAsset, type StudioAssets,
} from '@/lib/studio/brand-client';
import { cn } from '@/lib/utils';

type Copy = StudioTranslations['brand'];
type Notice = { text: string; error?: boolean; reference?: string };

const COLORS = ['primary', 'secondary', 'text', 'background'] as const;
const ASSET_FIELDS = ['logo', 'intro', 'outro'] as const;
const STYLES = ['bar', 'box', 'minimal'] as const;
const SIDES = ['start', 'center', 'end'] as const;
const WATERMARKS = ['none', 'top-start', 'top-end', 'bottom-start', 'bottom-end'] as const;
const ACCEPT = '.png,.jpg,.jpeg,.webp,.mp4,.mov,.mp3,.m4a,.wav';

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid min-w-0 gap-1.5 text-sm font-medium">{label}{children}</label>;
}

function Choose<T extends string>({ value, options, onChange, dir }: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  dir?: 'auto';
}) {
  return (
    <span className="relative block min-w-0">
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
        className="min-h-10 w-full appearance-none truncate rounded-md border border-input bg-background ps-3 pe-8 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      >
        {options.map((option) => <option dir={dir} key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute end-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
    </span>
  );
}

function clearAsset(kit: BrandKit, assetId: string): BrandKit {
  const next = { ...kit };
  for (const field of ASSET_FIELDS) {
    if (next[field] === assetId) delete next[field];
  }
  return next;
}

function BrandPreview({ channelId, kit, copy, lang }: { channelId: string; kit: BrandKit; copy: Copy; lang: 'en' | 'ar' }) {
  const [logo, setLogo] = useState<string>();
  useEffect(() => {
    if (!kit.logo) return;
    const controller = new AbortController();
    let url: string | undefined;
    fetchStudioAsset(channelId, kit.logo, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setLogo(url);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) reportError(error, { extra: { channelId, action: 'brand-logo-preview' } });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [channelId, kit.logo]);

  const { colors, lowerThird } = kit;
  const { style, position } = lowerThird;
  const first = kit.name.ar?.trim();
  const second = kit.name.en?.trim();
  const direction = first ? 'rtl' : second ? 'ltr' : lang === 'ar' ? 'rtl' : 'ltr';
  const align = { start: 'justify-start', center: 'justify-center', end: 'justify-end' }[position];
  return (
    <figure className="min-w-0 space-y-2">
      <figcaption className="text-sm font-medium">{copy.preview}</figcaption>
      <div className={cn('flex aspect-video items-end overflow-hidden rounded-lg border border-border p-[5%]', align)} dir={direction} style={{ backgroundColor: colors.background }}>
        <div
          className={cn('flex max-w-full items-center gap-2 py-2 [overflow-wrap:anywhere]', style !== 'minimal' && 'px-3', style === 'bar' && 'min-w-[50%] border-s-4', style === 'minimal' && 'border-b-2')}
          style={{
            color: colors.text,
            backgroundColor: style === 'box' ? colors.primary : style === 'bar' ? colors.secondary : undefined,
            borderColor: colors.primary,
          }}
        >
          {/* The URL is a private, authenticated blob that is revoked when the selection changes. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {logo && <img src={logo} alt="" width={36} height={36} className="max-h-9 shrink-0 object-contain" />}
          <div className="min-w-0">
            <p dir="auto" className="text-sm font-semibold">{first || second || copy.sample}</p>
            {first && second && <p className="text-xs"><bdi>{second}</bdi></p>}
          </div>
        </div>
      </div>
    </figure>
  );
}

export function BrandStudio({ channelId }: { channelId: string }) {
  const { t, lang, isRTL } = useLanguage();
  const copy = t.studio.brand;
  const [saved, setSaved] = useState<BrandKit>();
  const [draft, setDraft] = useState<BrandKit>();
  const [library, setLibrary] = useState<StudioAssets>();
  const [canEditKit, setCanEditKit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [attempt, setAttempt] = useState(0);
  const { confirm, dialog } = useConfirm();

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([getBrandKit(channelId, controller.signal), listStudioAssets(channelId, controller.signal)])
      .then(([brand, assets]) => {
        if (controller.signal.aborted) return;
        setSaved(brand.kit);
        setDraft(brand.kit);
        setCanEditKit(brand.canEdit);
        setLibrary(assets);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const reference = reportError(error, { shown: true, extra: { channelId, action: 'brand-load' } });
        setNotice({ text: copy.loadFailed, error: true, reference });
      });
    return () => controller.abort();
  }, [channelId, attempt, copy.loadFailed]);

  async function run(action: string, fallback: string, task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      await task();
    } catch (error) {
      const problem = error instanceof StudioBrandError ? error : undefined;
      const messages: Record<string, string | undefined> = {
        library_full: copy.full,
        too_large: copy.tooLarge,
        unsupported_type: copy.unsupported,
        empty: copy.unsupported,
      };
      const text = problem?.code ? messages[problem.code] : undefined;
      const reference = reportError(error, { shown: true, status: problem?.status, extra: { channelId, action } });
      setNotice({ text: text ?? fallback, error: true, reference });
    } finally {
      setBusy(false);
    }
  }

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const update = (changes: Partial<BrandKit>) => setDraft((current) => current && { ...current, ...changes });
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft || !canEditKit || !dirty) return;
    void run('brand-save', copy.saveFailed, async () => {
      const { kit } = await saveBrandKit(channelId, draft);
      setDraft(kit);
      setSaved(kit);
      setNotice({ text: copy.saved });
    });
  };

  function add(file: File) {
    if (!library?.canEdit) return;
    if (file.size > library.limits.maxAssetBytes) {
      setNotice({ text: copy.tooLarge, error: true });
      return;
    }
    void run('brand-asset-upload', copy.assetFailed, async () => {
      const name = (file.name.replace(/\.[^.]+$/, '').trim() || file.name).slice(0, 80);
      const asset = await uploadStudioAsset(channelId, file, name);
      setLibrary((current) => current && { ...current, assets: [asset, ...current.assets], bytes: current.bytes + asset.bytes });
      setNotice({ text: copy.added });
    });
  }

  async function remove(asset: StudioAsset) {
    if (!library?.canEdit || !await confirm({
      title: copy.removeTitle.replace('{name}', asset.name),
      description: copy.removeBody,
      confirmLabel: copy.remove,
      testId: 'studio-brand-remove',
    })) return;
    await run('brand-asset-remove', copy.assetFailed, async () => {
      await removeStudioAsset(channelId, asset.id);
      setLibrary((current) => current && { ...current, assets: current.assets.filter(({ id }) => id !== asset.id), bytes: current.bytes - asset.bytes });
      setDraft((current) => current && clearAsset(current, asset.id));
      setSaved((current) => current && clearAsset(current, asset.id));
      setNotice({ text: copy.removed });
    });
  }

  function download(asset: StudioAsset) {
    void run('brand-asset-download', copy.assetFailed, async () => {
      const blob = await fetchStudioAsset(channelId, asset.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const extensions: Record<string, string> = {
        'image/jpeg': 'jpg', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
      };
      const extension = extensions[asset.contentType] ?? asset.contentType.split('/')[1];
      link.href = url;
      link.download = extension && !asset.name.toLowerCase().endsWith(`.${extension}`) ? `${asset.name}.${extension}` : asset.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    });
  }

  const choices = <T extends keyof Copy>(values: readonly T[]) => values.map((value) => ({ value, label: copy[value] }));
  const status = notice && (
    <p role={notice.error ? 'alert' : 'status'} className={cn('text-sm', notice.error ? 'text-[var(--fanous-color-error-text)]' : 'text-muted-foreground')}>
      {notice.text}{notice.reference && <> <bdi>{notice.reference}</bdi></>}
    </p>
  );

  return (
    <div dir={isRTL ? 'rtl' : 'ltr'} className="mx-auto max-w-6xl space-y-5" data-testid="studio-brand">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-foreground">{copy.heading}</h1>
        <p className="text-sm text-muted-foreground">{copy.intro}</p>
      </header>
      {status}
      {!draft || !library ? (
        notice?.error
          ? <Button variant="outline" onClick={() => { setNotice(undefined); setAttempt((value) => value + 1); }}>{t.common.retry}</Button>
          : <p role="status" className="text-sm text-muted-foreground">{t.common.loading}</p>
      ) : (
        <>
          {!canEditKit && <p className="text-sm text-muted-foreground">{copy.readOnly}</p>}
          <section className="grid min-w-0 gap-5 rounded-xl border border-border bg-card p-4 text-card-foreground md:p-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" aria-label={copy.heading}>
            <form onSubmit={save} className="min-w-0 space-y-4">
              <fieldset disabled={!canEditKit || busy} className="min-w-0 space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label={copy.nameEn}><Input dir="ltr" lang="en" maxLength={80} value={draft.name.en ?? ''} onChange={(event) => update({ name: { ...draft.name, en: event.target.value } })} /></Field>
                  <Field label={copy.nameAr}><Input dir="rtl" lang="ar" maxLength={80} value={draft.name.ar ?? ''} onChange={(event) => update({ name: { ...draft.name, ar: event.target.value } })} /></Field>
                </div>
                <div className="space-y-2">
                  <h2 className="text-sm font-semibold">{copy.colors}</h2>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {COLORS.map((color) => (
                      <label key={color} className="grid gap-1.5 text-sm">
                        {copy[color]}
                        <span className="flex min-w-0 items-center gap-2 rounded-md border border-input bg-background px-2 py-1.5">
                          <input
                            type="color"
                            aria-label={copy[color]}
                            value={draft.colors[color]}
                            onChange={(event) => update({ colors: { ...draft.colors, [color]: event.target.value } })}
                            className="size-7 shrink-0 cursor-pointer bg-transparent disabled:cursor-default"
                          />
                          <bdi aria-hidden="true" className="truncate font-mono text-xs text-muted-foreground">{draft.colors[color]}</bdi>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  {ASSET_FIELDS.map((field) => (
                    <Field key={field} label={field === 'logo' ? copy.logo : field === 'intro' ? copy.introAsset : copy.outro}>
                      <Choose dir="auto" value={draft[field] ?? ''} options={[
                        { value: '', label: copy.none },
                        ...library.assets.filter((asset) => asset.kind === (field === 'logo' ? 'image' : 'video'))
                          .map((asset) => ({ value: asset.id, label: asset.name })),
                      ]} onChange={(value) => update({ [field]: value || undefined })} />
                    </Field>
                  ))}
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label={copy.style}><Choose value={draft.lowerThird.style} options={choices(STYLES)} onChange={(style) => update({ lowerThird: { ...draft.lowerThird, style } })} /></Field>
                  <Field label={copy.position}><Choose value={draft.lowerThird.position} options={choices(SIDES)} onChange={(position) => update({ lowerThird: { ...draft.lowerThird, position } })} /></Field>
                  <Field label={copy.watermark}><Choose value={draft.watermark} options={choices(WATERMARKS)} onChange={(watermark) => update({ watermark })} /></Field>
                </div>
              </fieldset>
              {canEditKit && <Button type="submit" disabled={busy || !dirty}>{copy.save}</Button>}
            </form>
            <BrandPreview key={draft.logo} channelId={channelId} kit={draft} copy={copy} lang={isRTL ? 'ar' : 'en'} />
          </section>
          <section aria-labelledby="studio-shared-assets" className="space-y-4 rounded-xl border border-border bg-card p-4 text-card-foreground md:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <h2 id="studio-shared-assets" className="text-base font-semibold">{copy.assets}</h2>
                <p className="text-sm text-muted-foreground">{copy.quota
                  .replace('{count}', formatInteger(lang, library.assets.length))
                  .replace('{max}', formatInteger(lang, library.limits.maxAssets))
                  .replace('{used}', formatBytes(lang, library.bytes))
                  .replace('{total}', formatBytes(lang, library.limits.maxTotalBytes))}</p>
              </div>
              {library.canEdit && (
                <label className={cn(buttonVariants({ variant: 'outline' }), 'cursor-pointer focus-within:ring-2 focus-within:ring-ring', busy && 'pointer-events-none opacity-60')}>
                  <Plus aria-hidden="true" className="size-4" />
                  {copy.add}
                  <input
                    aria-label={copy.add}
                    type="file"
                    accept={ACCEPT}
                    disabled={busy}
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = '';
                      if (file) add(file);
                    }}
                  />
                </label>
              )}
            </div>
            {library.canEdit && <p className="text-sm text-muted-foreground">{copy.formats.replace('{size}', formatBytes(lang, library.limits.maxAssetBytes))}</p>}
            {library.assets.length === 0 ? <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">{copy.empty}</p> : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {library.assets.map((asset) => (
                  <li key={asset.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <bdi className="text-sm font-medium [overflow-wrap:anywhere]">{asset.name}</bdi>
                      <p className="text-xs text-muted-foreground">{copy[asset.kind]} · {formatBytes(lang, asset.bytes)}</p>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      <Button variant="ghost" size="sm" disabled={busy} onClick={() => download(asset)}><Download aria-hidden="true" className="size-4" />{copy.download}</Button>
                      {library.canEdit && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void remove(asset)}><Trash2 aria-hidden="true" className="size-4" />{copy.remove}</Button>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {dialog}
        </>
      )}
    </div>
  );
}
