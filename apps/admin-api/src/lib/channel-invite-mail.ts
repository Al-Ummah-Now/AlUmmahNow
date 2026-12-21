/**
 * Email notifications for channel team invitations sent by email:
 * api-videos queues `{ v: 1, kind: 'channel_invite', inviteId }` on CONTACT_MAIL_QUEUE, and this
 * consumer reads the live pending invitation from api-videos before sending so a cancelled, accepted
 * or expired invitation is never emailed. Sent at most once via Resend Idempotency-Key.
 */
import { brandCopy, brandOfEnv, type Brand } from '@al-ummah/tenancy';
import {
  stripBidiControls,
  type ChannelInviteMail,
  type ChannelInviteMailJob,
  type ChannelMemberRole,
  type NotificationEmailLocale,
} from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { callVideos, VideosError, type VideosClientEnv } from './content/videosClient';
import { envTag, sendContactEmail, type RenderedEmail } from './contact-email';
import { formatEmailDate, renderEmail, type EmailBlock, type EmailDoc } from './email/layout';
import { MAX_ATTEMPTS, type QueueMessageLike } from './contact-mail-queue';
import { videosWebOrigin } from './invites';
import { logger } from './logger';

export function isChannelInviteMailJob(body: unknown): body is ChannelInviteMailJob {
  return !!body && typeof body === 'object' && (body as { kind?: unknown }).kind === 'channel_invite';
}

const COPY = {
  en: {
    someone: 'Someone',
    aChannel: 'a channel',
    greeting: 'Assalamu alaikum,',
    roles: { admin: 'Channel admin', editor: 'Editor', moderator: 'Moderator' } as Record<ChannelMemberRole, string>,
    subject: (channel: string, role: string) => `You’re invited to join ${channel} as ${role}`,
    preheader: 'Accept or decline your channel invitation.',
    heading: 'Channel team invitation',
    intro: (who: string, channel: string, role: string) => `${who} invited you to help manage ${channel} as ${role}.`,
    what: 'Sign in with this email address to accept or decline the invitation. Nothing changes unless you accept.',
    until: (date: string) => `This invitation stays open until ${date}.`,
    cta: 'View invitation',
    footer: 'You received this email because someone invited this address to a channel team on {brand}.',
    sign: '{brand}',
  },
  ar: {
    someone: 'أحد الأشخاص',
    aChannel: 'قناة',
    greeting: 'السلام عليكم،',
    roles: { admin: 'مشرف قناة', editor: 'محرر', moderator: 'مراقب' } as Record<ChannelMemberRole, string>,
    subject: (channel: string, role: string) => `دعوة للانضمام إلى ${channel} بدور ${role}`,
    preheader: 'يمكنك قبول دعوة القناة أو رفضها.',
    heading: 'دعوة لفريق قناة',
    intro: (who: string, channel: string, role: string) => `دعاك ${who} للمساعدة في إدارة ${channel} بدور ${role}.`,
    what: 'سجّل الدخول بهذا البريد الإلكتروني لقبول الدعوة أو رفضها. لا يتغيّر شيء ما لم تقبل.',
    until: (date: string) => `تبقى هذه الدعوة مفتوحة حتى ${date}.`,
    cta: 'عرض الدعوة',
    footer: 'وصلتك هذه الرسالة لأن أحدهم دعا هذا البريد للانضمام إلى فريق قناة على {brand}.',
    sign: '{brand}',
  },
} as const;

const ARABIC_RE = /[\u0600-\u06ff]/;

function inviteLocale(mail: ChannelInviteMail): NotificationEmailLocale {
  const chEn = stripBidiControls(mail.channel.nameLocalized?.en ?? '').trim();
  const chAr = stripBidiControls(mail.channel.nameLocalized?.ar ?? '').trim();
  if (chAr && !chEn) return 'ar';
  if (!chEn && ARABIC_RE.test(mail.channel.name ?? '')) return 'ar';
  return 'en';
}

export interface ChannelInviteEmailInput {
  brand: Brand;
  mail: ChannelInviteMail;
  locale?: NotificationEmailLocale;
  origin: string | null;
  environment?: string;
}

export function renderChannelInviteEmail(input: ChannelInviteEmailInput): RenderedEmail {
  const locale = input.locale ?? inviteLocale(input.mail);
  const s = brandCopy(COPY[locale], input.brand, locale);
  const pickName = (n: { name: string | null; nameLocalized?: Record<string, string> }, fallback: string) =>
    stripBidiControls(n.nameLocalized?.[locale] ?? '').trim() || stripBidiControls(n.name ?? '').trim() || fallback;
  const rawChannel = pickName(input.mail.channel, '');
  const channel = rawChannel ? (locale === 'ar' ? `القناة ${rawChannel}` : rawChannel) : s.aChannel;
  const who = pickName(input.mail.inviter, s.someone);
  const roleLabel = s.roles[input.mail.role] ?? s.roles.editor;
  const ctaUrl = input.origin ? `${input.origin}/${locale}/settings/channel-invites` : null;

  const blocks: EmailBlock[] = [
    { kind: 'p', text: s.intro(who, channel, roleLabel) },
    { kind: 'p', text: s.what },
    { kind: 'p', text: s.until(formatEmailDate(input.mail.expiresAt, locale)) },
  ];

  const subject = `${envTag(input.environment)}${s.subject(channel, roleLabel)}`;
  const doc: EmailDoc = {
    brand: input.brand,
    locale,
    subject,
    preheader: s.preheader,
    heading: s.heading,
    greeting: s.greeting,
    blocks,
    ...(ctaUrl ? { cta: { label: s.cta, url: ctaUrl } } : {}),
    signoff: s.sign,
    reason: s.footer,
  };
  const rendered = renderEmail(doc);
  return {
    to: input.mail.to,
    subject,
    html: rendered.html,
    text: rendered.text,
  };
}

type Outcome = 'done' | 'retry' | 'failed';

async function readMail(env: VideosClientEnv, inviteId: string): Promise<ChannelInviteMail | null> {
  try {
    return await callVideos<ChannelInviteMail>(env, `/channel-invite-mails/${encodeURIComponent(inviteId)}`);
  } catch (error) {
    if (error instanceof VideosError && error.status === 404) return null;
    throw error;
  }
}

/** Sends one channel email invitation. Never throws; caller acks or retries by outcome. */
export async function processChannelInviteMailJob(
  env: AdminBindings & VideosClientEnv,
  msg: QueueMessageLike<ChannelInviteMailJob>,
): Promise<Outcome> {
  const job = msg.body;
  try {
    if (job.v !== 1 || !job.inviteId) {
      logger.error('[ChannelInviteMail] Malformed job dropped', { id: msg.id });
      return 'done';
    }
    const mail = await readMail(env, job.inviteId);
    if (!mail) return 'done';
    const email = renderChannelInviteEmail({
      brand: brandOfEnv(env),
      mail,
      origin: videosWebOrigin(env),
      environment: env.ENVIRONMENT,
    });
    const result = await sendContactEmail(env, email, { idempotencyKey: `channel-invite-${job.inviteId}` });
    if (result.status !== 'failed') return 'done';
    if (result.retryable && msg.attempts < MAX_ATTEMPTS) return 'retry';
    logger.error('[ChannelInviteMail] Email failed for good', {
      alert: 'channel_invite_email_failed',
      inviteId: job.inviteId,
      attempts: msg.attempts,
      reason: result.error ?? 'send failed',
    });
    return 'failed';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (msg.attempts < MAX_ATTEMPTS) {
      logger.warn('[ChannelInviteMail] Job errored; will retry', { inviteId: job.inviteId, attempts: msg.attempts, error: reason });
      return 'retry';
    }
    logger.error('[ChannelInviteMail] Email failed after retries', {
      alert: 'channel_invite_email_failed',
      inviteId: job.inviteId,
      attempts: msg.attempts,
      reason,
    });
    return 'failed';
  }
}
