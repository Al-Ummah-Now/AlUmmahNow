'use client';

import { RefreshCw } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { UPDATE_CHECK_MS, UPDATE_SNOOZE_MS, visibleUpdate, type UpdateSnooze } from '@al-ummah/shared-types';
import { versionCopy } from './copy';
import { serverVersionReloadRequested, subscribeToVersionReload, versionReloadRequested } from './reload-request';
import styles from './version-update.module.css';

export function VersionUpdateBar({ locale, stage, admin = false, showNotes = false, confirmReload }: {
  locale: 'en' | 'ar';
  stage: boolean;
  admin?: boolean;
  showNotes?: boolean;
  confirmReload: () => Promise<boolean>;
}) {
  const copy = versionCopy[locale];
  const field = stage ? 'commit' : 'version';
  const loaded = (stage ? process.env.NEXT_PUBLIC_BUILD_COMMIT : process.env.NEXT_PUBLIC_BUILD_VERSION) ?? 'dev';
  const [deployed, setDeployed] = useState<string | null>(null);
  const [snooze, setSnooze] = useState<UpdateSnooze | null>(null);
  const [now, setNow] = useState(0);
  const needsReload = useSyncExternalStore(subscribeToVersionReload, versionReloadRequested, serverVersionReloadRequested);
  const version = visibleUpdate(loaded, deployed, snooze, now, needsReload);

  useEffect(() => {
    const controller = new AbortController();
    let checking = false;
    async function check() {
      if (document.hidden || checking) return;
      checking = true;
      try {
        const response = await fetch('/api/build-version', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) return;
        const build = await response.json() as Record<string, unknown>;
        if (!controller.signal.aborted && typeof build[field] === 'string') {
          setDeployed(build[field]);
          setNow(Date.now());
        }
      } catch {
        // Offline clients try again on focus or the next visible tick.
      } finally {
        checking = false;
      }
    }
    const onError = (event: Event) => {
      if (event.target instanceof HTMLScriptElement || event.target instanceof HTMLLinkElement ||
          event.target instanceof HTMLImageElement ||
          (event instanceof ErrorEvent && /ChunkLoadError|dynamically imported module|loading chunk/i.test(event.message))) void check();
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      if (/ChunkLoadError|dynamically imported module|loading chunk/i.test(String(event.reason))) void check();
    };
    const timer = window.setInterval(check, UPDATE_CHECK_MS);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('error', onError, true);
    window.addEventListener('unhandledrejection', onRejection);
    void check();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('error', onError, true);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, [field]);

  useEffect(() => {
    if (!snooze) return;
    const expiry = window.setTimeout(() => setNow(Date.now()), Math.max(0, snooze.until - Date.now()));
    return () => window.clearTimeout(expiry);
  }, [snooze]);

  if (!version) return null;
  return (
    <aside role="status" aria-live="polite" className={styles.bar}>
      <div className={styles.heading}>
        <RefreshCw aria-hidden="true" size={18} className={styles.icon} />
        <span className={styles.message}>{copy.ready(admin ? copy.admin : copy.site)}</span>
      </div>
      <div className={styles.actions}>
        <button type="button" className={`${styles.button} ${styles.primary}`} onClick={async () => {
          const dirty = new Event('aun:reload-request', { cancelable: true });
          const canReload = window.dispatchEvent(dirty) && !document.querySelector('[data-unsaved-changes="true"]');
          if (canReload || await confirmReload()) window.location.reload();
        }}>{copy.reload}</button>
        {showNotes && version !== loaded && <a className={`${styles.button} ${styles.outline}`} href={`/release-notes?product=admin#${encodeURIComponent(version)}`}>{copy.whatsNew}</a>}
        <button type="button" className={styles.button} onClick={() => setSnooze({ version, until: Date.now() + UPDATE_SNOOZE_MS })}>{copy.later}</button>
      </div>
    </aside>
  );
}
