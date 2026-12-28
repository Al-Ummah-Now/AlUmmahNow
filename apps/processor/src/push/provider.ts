/**
 * Push providers (Epic 9.4). One interface for APNs, FCM, WNS and Web Push.
 *
 * Messages carry the translation key + params, never rendered text: APNs
 * (`loc-key`/`loc-args`) and FCM (`body_loc_key`) localise on the device, and
 * WNS/Web Push service workers render with the app's bundled strings. The
 * device's `locale` is passed for adapters that must render server-side: APNs and FCM send the
 * finished text for the keys released apps have no words for (shared-types pushTextOf).
 *
 * Real adapters (push/senders) need credentials from Secrets Store (APNs .p8 key,
 * Firebase service account, WNS package secret: #414; the VAPID key pair: #1287).
 * Until a provider's secrets are set, it falls back to LogOnlyPushProvider.
 */
import type { NotificationCategory, NotificationKey, NotificationParams, StaffAlertKind } from '@al-ummah/shared-types';
import { logger } from '../lib/logger';
import { ApnsPushProvider, type ApnsEnv } from './senders/apns';
import { FcmPushProvider, type FcmEnv } from './senders/fcm';
import { WnsPushProvider, type WnsEnv } from './senders/wns';
import { WebPushProvider, type WebPushEnv } from './senders/webpush';

export type PushProviderName = 'apns' | 'fcm' | 'wns' | 'webpush';
/** The app that registered the device (push_devices.app, #1264): picks the APNs topic. */
export type PushApp = 'viewer' | 'studio' | 'admin';
/** Ordinary notifications reach these apps; the staff Admin app only gets review and staff alerts. */
export const NOTIFICATION_APPS: readonly PushApp[] = ['viewer', 'studio'];

export interface PushTarget {
  installId: string;
  userId: string;
  app: PushApp;
  platform: string;
  provider: PushProviderName;
  /** Device token, WNS channel URI, or Web Push subscription JSON. */
  token: string;
  locale: string | null;
}

export interface PushMessage {
  notificationId: string;
  notificationKey: NotificationKey;
  category: NotificationCategory;
  params: NotificationParams;
  actionUrl?: string;
}

export type PushResult =
  | { ok: true }
  /** invalidToken: the provider says the token is gone (410 / Unregistered); the device row is deleted. */
  | {
      ok: false;
      invalidToken: boolean;
      error: string;
      /** A transient failure (429, 5xx, network): dispatch retries this device later through the queue. */
      retryable?: boolean;
    };

/**
 * A review alert for the staff Admin app (src/review-alerts). Rendered text only, one fixed
 * sentence: never a title, channel, reason, thumbnail or media URL.
 * - alert: a visible, time-sensitive notification (APNs interruption-level time-sensitive,
 *   FCM high priority on the `review_queue` channel, a WNS toast in the review group)
 * - clear: silent; the app removes the alert for `reviewId` (claimed or decided elsewhere)
 */
export interface AlertPush {
  kind: 'alert' | 'clear';
  /** The review item: deep link, collapse id / tag, and what a clear removes. */
  reviewId: string;
  title?: string;
  body?: string;
  /** Notification action labels in the device's language (Approve and reject are never offered). */
  openLabel?: string;
  claimLabel?: string;
  /** The notification group's title in the device's language (WNS toast header: "Admin · Review queue"). */
  groupTitle?: string;
  /** Opened by the notification's Open action. */
  actionUrl?: string;
  /** How long the push is worth delivering (s): a late alert is noise. */
  ttlSeconds: number;
}

/**
 * An alert for the staff Admin app about a queue other than video review (shared-types staff-alerts.ts), or that a
 * review the person followed has been decided. One fixed sentence per kind: no names, titles, amounts or counts. A later one of the same kind replaces the earlier one.
 */
export interface StaffNotice {
  alert: StaffAlertKind | 'review_decided';
  title: string;
  body: string;
  /** The admin page it opens. */
  actionUrl: string;
  /** Breaks through a focus mode where the system allows it: the site is down. */
  urgent: boolean;
  ttlSeconds: number;
}

export interface PushProvider {
  readonly name: string;
  send(target: PushTarget, message: PushMessage): Promise<PushResult>;
  sendAlert(target: PushTarget, alert: AlertPush): Promise<PushResult>;
  sendNotice(target: PushTarget, notice: StaffNotice): Promise<PushResult>;
}

/** Stand-in until a provider's credentials are configured: records what would be sent. */
export class LogOnlyPushProvider implements PushProvider {
  readonly name = 'log-only';
  async send(target: PushTarget, message: PushMessage): Promise<PushResult> {
    logger.debug('Push (log-only)', {
      provider: target.provider,
      platform: target.platform,
      installId: target.installId,
      notificationId: message.notificationId,
      key: message.notificationKey,
    });
    return { ok: true };
  }
  async sendAlert(target: PushTarget, alert: AlertPush): Promise<PushResult> {
    logger.debug('Review alert push (log-only)', {
      provider: target.provider,
      app: target.app,
      installId: target.installId,
      reviewId: alert.reviewId,
      kind: alert.kind,
    });
    return { ok: true };
  }
  async sendNotice(target: PushTarget, notice: StaffNotice): Promise<PushResult> {
    logger.debug('Staff alert push (log-only)', { provider: target.provider, app: target.app, installId: target.installId, alert: notice.alert });
    return { ok: true };
  }
}

export type PushProviders = Record<PushProviderName, PushProvider>;

/** Secrets Store bindings of the senders (wrangler configs); a missing one keeps that provider log-only. */
export type PushSenderEnv = ApnsEnv & FcmEnv & WnsEnv & WebPushEnv;

/**
 * The provider per push service. APNs, FCM, WNS (#414) and Web Push (#1287: VAPID + RFC 8291)
 * send for real once their secrets are set; until then, and always without an env (tests), they
 * are log-only.
 */
export function resolvePushProviders(env?: PushSenderEnv): PushProviders {
  const logOnly = new LogOnlyPushProvider();
  if (!env) return { apns: logOnly, fcm: logOnly, wns: logOnly, webpush: logOnly };
  return {
    apns: new ApnsPushProvider(env, logOnly),
    fcm: new FcmPushProvider(env, logOnly),
    wns: new WnsPushProvider(env, logOnly),
    webpush: new WebPushProvider(env, logOnly),
  };
}
