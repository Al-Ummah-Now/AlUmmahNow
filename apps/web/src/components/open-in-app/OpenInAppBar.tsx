'use client';

/**
 * "Open in app" for Android phones (wiki AUN-APP-UPDATES §14.2): one small bar in the page, never over it. The button is a
 * plain link that is whole in the server's HTML, so it works before the scripts have loaded.
 */
import { useSearchParams } from 'next/navigation';
import type { Player } from 'video.js';
import { X } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { parseTime } from '@/lib/embed/params';
import { logger } from '@/lib/logger-client';
import { appPath, openInAppHref, type OpenInAppTarget } from '@/lib/open-in-app/address';
import { useOpenInApp } from './OpenInAppProvider';
import '@/theme/open-in-app.css';

interface OpenInAppBarProps {
  target: OpenInAppTarget;
  /** What plays on the page: paused on a press, and a video goes on in the app from its second */
  player?: React.RefObject<Player | null>;
  /** Where it stands, for its margins (theme/open-in-app.css) */
  place: 'player' | 'short' | 'channel' | 'list' | 'post';
}

/** Where the viewer is: null before anything has played, and 0 at the end (the app starts it again) */
function playedSeconds(player: Player): number | null {
  // Not in video.js's own types
  const { ended, played } = player as unknown as { ended?: () => boolean; played?: () => TimeRanges };
  if (ended?.call(player)) return 0;
  const seconds = player.currentTime() ?? 0;
  return seconds > 0 || (played?.call(player).length ?? 0) > 0 ? seconds : null;
}

export function OpenInAppBar(props: OpenInAppBarProps) {
  return useOpenInApp() ? <Bar {...props} /> : null;
}

function Bar({ target, player, place }: OpenInAppBarProps) {
  const open = useOpenInApp();
  const { t, lang } = useLanguage();
  const locale = lang === 'ar' ? 'ar' : 'en';
  const linkStart = parseTime(useSearchParams()?.get('t'));
  const path = appPath(target, locale);
  const href = open && openInAppHref(open.app, target, locale, linkStart);
  if (!open || !path || !href) return null;
  const copy = t.openInApp;
  const name = t.common.appName;

  const onPress = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const playing = player?.current;
    if (playing && !playing.isDisposed()) {
      // The browser follows the address as it is after this handler
      event.currentTarget.href = openInAppHref(open.app, target, locale, playedSeconds(playing) ?? linkStart) ?? href;
      playing.pause();
    }
    logger.debug('[OpenInApp] Pressed', { kind: target.kind });
    open.pressed(path);
  };

  return (
    <div className="oia" data-place={place} data-testid="open-in-app">
      <section className="oia-bar" aria-label={copy.label.replace('{app}', name)}>
        <div className="oia-app">
          {/* eslint-disable-next-line @next/next/no-img-element -- a small static file, nothing to optimise */}
          <img src={open.app.icon} alt="" width={36} height={36} decoding="async" />
          <p className="oia-name"><strong>{name}</strong><span>{copy.platform}</span></p>
        </div>
        {/* A press on Close before the page is ready is kept (lib/forms/keep-click-before-hydration.ts) */}
        <div className="oia-actions" data-keep-clicks="">
          <a href={href} onClick={onPress} className="b b-primary" data-testid="open-in-app-link">{copy.open}</a>
          <button type="button" onClick={open.close} aria-label={copy.hide} className="oia-close" data-testid="open-in-app-close"><X aria-hidden="true" /></button>
        </div>
        <p role="status" className="oia-missed">
          {open.missed === path && <>{copy.missed} <a href={open.app.storeUrl[locale]} rel="noopener" data-testid="open-in-app-store">{copy.store}</a></>}
        </p>
      </section>
    </div>
  );
}
