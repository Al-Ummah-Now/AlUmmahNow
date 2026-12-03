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
  confirm_member_change: {
    en: 'Grant {role} access on “{channel}” to {target}?',
    ar: 'منح صلاحية {role} على قناة «{channel}» إلى {target}؟',
  },
  confirm_end_live: {
    en: 'End the live stream “{title}” now? Viewers will be disconnected.',
    ar: 'إنهاء البث المباشر «{title}» الآن؟ سينقطع المشاهدون.',
  },
  audit_via_label: { en: 'via {clientName}', ar: 'عبر {clientName}' },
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
