/**
 * Non-error copy for agent access (wiki AUN-AGENTS §7.2): confirmations the MCP server and the
 * `aun` CLI show before a risky action, and the audit label. Errors live in api-error.ts.
 * Numbers are filled in the reader's language (Arabic ٠–٩, no grouping); text values as given.
 */
import { formatNumber } from './locale-format.ts';
export type AgentCopyLang = 'en' | 'ar';

export const AGENT_COPY = Object.freeze({
  confirm_bulk_delete: {
    en: 'Move {count} videos to Trash? They can be restored for 30 days.',
    ar: 'نقل {count} من المرئيات إلى سلة المهملات؟ يمكنك استعادتها خلال ٣٠ يومًا.',
  },
  confirm_publish_now: {
    en: 'Publish “{title}” to your channel right now? Pre-publication review still applies.',
    ar: 'نشر المرئي «{title}» على قناتك الآن؟ ستظل المراجعة قبل النشر سارية.',
  },
  confirm_bulk_publish: {
    en: 'Make {count} videos public now? Pre-publication review still applies.',
    ar: 'جعل {count} من المرئيات عامة الآن؟ ستظل المراجعة قبل النشر سارية.',
  },
  confirm_notes_delete_all: {
    en: 'Delete all your private notes? This can’t be undone.',
    ar: 'حذف جميع ملاحظاتك الخاصة؟ لا يمكن التراجع عن ذلك.',
  },
  confirm_notes_delete_video: {
    en: 'Delete all your private notes on video {video}? This can’t be undone.',
    ar: 'حذف جميع ملاحظاتك الخاصة على المرئي {video}؟ لا يمكن التراجع عن ذلك.',
  },
  confirm_member_change: {
    en: 'Grant {role} access on “{channel}” to {target}?',
    ar: 'منح صلاحية {role} على قناة «{channel}» إلى {target}؟',
  },
  confirm_end_live: {
    en: 'End the live stream “{title}” now? Viewers will be disconnected.',
    ar: 'إنهاء البث المباشر «{title}» الآن؟ سينقطع المشاهدون.',
  },
  confirm_member_remove: {
    en: 'Remove {target} from “{channel}”? Their role on it ends at once.',
    ar: 'إزالة {target} من قناة «{channel}»؟ ينتهي دوره فيها فورًا.',
  },
  confirm_invite_cancel: {
    en: 'Cancel the invitation for {target} to “{channel}”?',
    ar: 'إلغاء دعوة {target} إلى قناة «{channel}»؟',
  },
  confirm_invite_accept: {
    en: 'Accept the invitation to “{channel}” as {role}?',
    ar: 'قبول الدعوة إلى قناة «{channel}» بدور {role}؟',
  },
  confirm_invite_decline: {
    en: 'Decline the invitation to “{channel}”?',
    ar: 'رفض الدعوة إلى قناة «{channel}»؟',
  },
  confirm_move_offer: {
    en: 'Offer to move “{channel}” to {target}? Once they accept, they own it.',
    ar: 'عرض نقل قناة «{channel}» إلى {target}؟ عند قبول العرض تنتقل إليه ملكيتها.',
  },
  confirm_move_cancel: {
    en: 'Withdraw the offer to move “{channel}”?',
    ar: 'سحب عرض نقل قناة «{channel}»؟',
  },
  confirm_move_accept: {
    en: 'Accept “{channel}”? You become its owner.',
    ar: 'قبول قناة «{channel}»؟ ستصبح مالكها.',
  },
  confirm_move_decline: {
    en: 'Decline the offer to move “{channel}” to you?',
    ar: 'رفض عرض نقل قناة «{channel}» إليك؟',
  },
  confirm_post_delete: {
    en: 'Delete this post from your channel? Only an admin can bring it back.',
    ar: 'حذف هذا المنشور من قناتك؟ لا يستطيع استعادته إلا أحد المشرفين.',
  },
  confirm_social_disconnect: {
    en: 'Disconnect {network} account {account}? New uploads stop being posted there.',
    ar: 'فصل حساب {network} ‏{account}؟ لن تُنشر المرئيات الجديدة عليه بعد الآن.',
  },
  confirm_webhook_delete: {
    en: 'Delete the webhook to {host}? It stops getting events at once.',
    ar: 'حذف الإشعار التلقائي المرسل إلى {host}؟ سيتوقف عن تلقي الأحداث فورًا.',
  },
  confirm_webhook_rotate: {
    en: 'Make a new signing secret for the webhook to {host}? The old secret stops working at once.',
    ar: 'إنشاء سرّ توقيع جديد للإشعار التلقائي المرسل إلى {host}؟ يتوقف السرّ القديم عن العمل فورًا.',
  },
  confirm_site_page_delete: {
    en: 'Delete the site page “{title}”? This can’t be undone.',
    ar: 'حذف صفحة الموقع «{title}»؟ لا يمكن التراجع عن ذلك.',
  },
  confirm_import_cancel: {
    en: 'Stop this YouTube import? Videos already imported stay on your channel.',
    ar: 'إيقاف هذا الاستيراد من يوتيوب؟ تبقى المرئيات المستوردة على قناتك.',
  },
  audit_via_label: { en: 'via {clientName}', ar: 'عبر {clientName}' },
  /** Studio's own sign-in, marked by an assistant (AUN-AGENTS-LOCAL §4.3, AGT-D17) */
  audit_via_agent_in_studio: { en: 'via {agentName} in Studio', ar: 'عبر {agentName} في الاستوديو' },
} as const satisfies Record<string, Record<AgentCopyLang, string>>);

export type AgentCopyKey = keyof typeof AGENT_COPY;

/** The copy in a language with its {placeholders} filled. */
export function agentCopy(key: AgentCopyKey, lang: AgentCopyLang, values: Record<string, string | number> = {}): string {
  return AGENT_COPY[key][lang].replace(/\{([a-zA-Z]+)\}/g, (whole, name: string) => {
    const value = values[name];
    if (value === undefined) return whole;
    return typeof value === 'number' ? formatNumber(lang, value, { useGrouping: false }) : value;
  });
}

/** The parts of a request origin (request-origin.ts) an audit label reads. */
export interface AuditViaOrigin {
  clientId?: string;
  clientName?: string;
  agentName?: string;
  agentReported?: boolean;
}

/**
 * The "via …" label of an audit row: "via Claude in Studio" for a call Studio marked for an
 * assistant, "via <clientName>" for an agent token, else undefined (a person's own action).
 */
export function auditViaLabel(origin: AuditViaOrigin | null | undefined, lang: AgentCopyLang): string | undefined {
  if (!origin) return undefined;
  if (origin.agentReported === true && origin.agentName) return agentCopy('audit_via_agent_in_studio', lang, { agentName: origin.agentName });
  const clientName = origin.clientName || origin.clientId;
  return clientName ? agentCopy('audit_via_label', lang, { clientName }) : undefined;
}
