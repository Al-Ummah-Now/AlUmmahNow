'use client';
// The live preview: the package compiled in the browser on every edit, rendered into an iframe with
// the videos site's own component stylesheets. Phone or desktop, light or dark, English or Arabic.
import { useEffect, useMemo, useRef, useState } from 'react';
import { artSvgPaths, compilePackage, svgProblem, validatePackage, type ThemePackage } from '@al-ummah/theme-packages';
import { useLanguage } from '@/i18n/I18nProvider';
import { useUrlState } from '@/hooks/useUrlState';
import { previewDocument, type PreviewPage } from './preview-document';

const URL_STATE = { preview: ['watch', 'settings', 'components'], previewMode: ['light', 'dark'], previewLang: ['en', 'ar'], previewDevice: ['phone'] } as const;

const seg = 'px-2.5 py-1 text-xs font-medium border border-border first:rounded-s last:rounded-e -ms-px first:ms-0';
const on = 'bg-accent text-on-accent';
const off = 'bg-surface-2 text-fg hover:bg-surface-hover';

function Segmented<T extends string>({ value, options, onChange, label, testId }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string; testId: string }) {
  return (
    <div role="group" data-keep-clicks="" aria-label={label} className="inline-flex" data-testid={testId}>
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)} className={`${seg} ${v === value ? on : off}`} data-testid={`${testId}-${v}`}>{text}</button>
      ))}
    </div>
  );
}

/** `followMode` is the mode being edited: the preview shows it until another one is chosen here. */
export function Preview({ theme, assetUrl, followMode }: { theme: ThemePackage; assetUrl: (path: string) => string; followMode?: 'light' | 'dark' }) {
  const { t, locale } = useLanguage();
  const [url, setUrl] = useUrlState(URL_STATE);
  const ownMode = followMode ?? 'dark';
  const ownLang = locale === 'ar' ? 'ar' : 'en';
  const page = (url.preview as PreviewPage | undefined) ?? 'home';
  const mode = (url.previewMode as 'light' | 'dark' | undefined) ?? ownMode;
  const lang = (url.previewLang as 'en' | 'ar' | undefined) ?? ownLang;
  const device = url.previewDevice === 'phone' ? 'phone' : 'desktop';
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.5);

  // The theme's art (the sign-in banner's, from imagery.headerGraphic) is compiled from the SVG text with the
  // theme's colours written in, as publishing does: fetch the files it names, once per file
  const [svgs, setSvgs] = useState<Record<string, string>>({});
  // Contrast errors can be previewed so editors can adjust colours in context.
  const canPreview = useMemo(() => validatePackage(theme).errors.every((issue) =>
    issue.code === 'contrast' || issue.code === 'headerContrast' || issue.code === 'bannerText'), [theme]);
  const artPaths = canPreview ? artSvgPaths(theme).join('\n') : '';
  useEffect(() => {
    let live = true;
    const wanted = artPaths ? artPaths.split('\n') : [];
    Promise.all(wanted.map(async (path) => {
      const url = assetUrl(path);
      try {
        const res = await fetch(url);
        const svg = res.ok ? await res.text() : '';
        return [url, svg && !svgProblem(svg) ? svg : ''] as const;
      } catch { return [url, ''] as const; }
    })).then((loaded) => { if (live) setSvgs(Object.fromEntries(loaded)); });
    return () => { live = false; };
  }, [artPaths, assetUrl]);

  // Keep the last validated CSS while a value is being edited.
  const [css, setCss] = useState('');
  useEffect(() => {
    if (!canPreview) return;
    const timer = setTimeout(() => {
      try { setCss(compilePackage(theme, { assetUrl, svgText: (path) => svgs[assetUrl(path)] || undefined }).css); } catch { /* the validator names the problem */ }
    }, 120);
    return () => clearTimeout(timer);
  }, [theme, assetUrl, svgs, canPreview]);

  const width = device === 'phone' ? 390 : 1280;
  const height = device === 'phone' ? 844 : 860;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setScale(Math.min(1, el.clientWidth / width));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [width]);

  // The page structure changes with page/lang/mode; theme edits only swap the <style> in place
  const doc = useMemo(() => previewDocument({ themeId: theme.id, css: '', page, mode, lang }), [theme.id, page, mode, lang]);
  useEffect(() => {
    const d = frame.current?.contentDocument;
    const style = d?.getElementById('pv-theme');
    if (style) style.textContent = css;
  }, [css, doc]);

  return (
    <section aria-label={t('themeBuilder.preview')} className="flex flex-col gap-2" data-testid="theme-preview">
      <div className="flex flex-wrap gap-2 items-center">
        <Segmented testId="preview-page" label={t('themeBuilder.preview')} value={page} onChange={(preview) => setUrl({ preview })} options={[['home', t('themeBuilder.pageHome')], ['watch', t('themeBuilder.pageWatch')], ['settings', t('themeBuilder.pageSettings')], ['components', t('themeBuilder.pageComponents')]]} />
        <Segmented testId="preview-mode" label="mode" value={mode} onChange={(v) => setUrl({ previewMode: v === ownMode ? undefined : v })} options={[['light', t('themeBuilder.modeLight')], ['dark', t('themeBuilder.modeDark')]]} />
        <Segmented testId="preview-lang" label="lang" value={lang} onChange={(v) => setUrl({ previewLang: v === ownLang ? undefined : v })} options={[['en', 'English'], ['ar', 'العربية']]} />
        <Segmented testId="preview-device" label="device" value={device} onChange={(previewDevice) => setUrl({ previewDevice })} options={[['desktop', t('themeBuilder.desktop')], ['phone', t('themeBuilder.phone')]]} />
      </div>
      <div ref={box} className="w-full overflow-hidden rounded border border-border bg-surface-2" style={{ height: height * scale }}>
        <iframe
          ref={frame}
          title={t('themeBuilder.preview')}
          srcDoc={doc}
          sandbox="allow-same-origin"
          onLoad={() => { const s = frame.current?.contentDocument?.getElementById('pv-theme'); if (s) s.textContent = css; }}
          data-testid="theme-preview-frame"
          style={{ width, height, transform: `scale(${scale})`, transformOrigin: locale === 'ar' ? 'top right' : 'top left', border: 0, display: 'block', marginInlineStart: device === 'phone' ? `calc(50% - ${(width * scale) / 2}px)` : 0 }}
        />
      </div>
    </section>
  );
}
