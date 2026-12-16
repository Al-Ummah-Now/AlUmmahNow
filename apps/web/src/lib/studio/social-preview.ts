/**
 * Studio → Social → Post text preview: what each connected network would receive, composed by the sender's own code
 * (shared-types composePostText), filled in from the channel's newest item of the kind or from a sample.
 */
import {
  SOCIAL_NETWORKS,
  SOCIAL_NETWORK_RULES,
  composePostText,
  measureText,
  defaultFormat,
  type SocialAccountView,
  type SocialEvent,
  type SocialFormat,
  type SocialLanguage,
  type SocialNetwork,
  type SocialPostText,
  type SocialPreview,
  type SocialTemplateValues,
} from '@al-ummah/shared-types';

/** One preview tab: a connected network with the format its account posts this kind of item in. */
export interface PreviewTarget {
  network: SocialNetwork;
  format: SocialFormat;
  includeLink: boolean;
  /** The account's own text limit (a Mastodon instance's), when known; else the network default */
  limit?: number;
}

/** The connected networks (one tab each, site order); the first account of a network decides its format. */
export function previewTargets(accounts: readonly SocialAccountView[], event: SocialEvent): PreviewTarget[] {
  return SOCIAL_NETWORKS.flatMap((network) => {
    const account = accounts.find((a) => a.network === network);
    if (!account) return [];
    const rule = account.rules.find((r) => r.event === event);
    return [{ network, format: rule?.format ?? defaultFormat(event), includeLink: !!rule?.includeLink, ...(account.maxChars ? { limit: account.maxChars } : {}) }];
  });
}

/** The placeholder values: the newest item of the kind, else a sample titled `sampleTitle` linking to the channel page. */
export function previewValues(event: SocialEvent, lang: SocialLanguage, preview: SocialPreview | null | undefined, sampleTitle: string): { values: SocialTemplateValues; fromSample: boolean } {
  const item = preview?.items[event];
  const channel = preview?.channel[lang] ?? '';
  if (item) {
    return { values: { title: item.title[lang], channel, url: item.url[lang], text: item.byLanguage?.[lang]?.text ?? item.text ?? item.title[lang] }, fromSample: false };
  }
  return { values: { title: sampleTitle, channel, url: preview?.channelUrl[lang] ?? '', text: sampleTitle }, fromSample: true };
}

/** The post text a target receives (the sender's composition, unchanged). */
export function previewText(template: string, event: SocialEvent, target: PreviewTarget, values: SocialTemplateValues): SocialPostText {
  return composePostText({ template, values, network: target.network, event, format: target.format, includeLink: target.includeLink, limit: target.limit ?? null });
}

/**
 * What picture a network shows with the post, as the sender sends it (wiki AUN-SOCIAL, cover on social; api-videos
 * lib/social/adapters):
 * - `video`: a native video post; the network shows its own frame of the video.
 * - `images`: a post's cards or photos go as images (the first is shown; the plan note says how they split).
 * - `photo`: Telegram sends the cover as a photo with the text as its caption; past a caption's 1,024 characters the
 *   text follows the photo as a reply (`reply`).
 * - `uploadedCard`: Bluesky's link card, its picture (the cover) uploaded with the post; no picture without a cover.
 * - `pageCard`: a card the network makes from the page's own link preview (X, Mastodon, and Telegram without a cover).
 * - `none`: the text has no link and there is no cover: text only.
 */
export type PreviewShape =
  | { kind: 'video' }
  | { kind: 'images'; image?: string }
  | { kind: 'photo'; image: string; reply: boolean; captionLength: number; captionLimit: number }
  | { kind: 'uploadedCard'; image?: string }
  | { kind: 'pageCard'; image?: string }
  | { kind: 'none' };

export function previewShape(input: {
  target: PreviewTarget;
  event: SocialEvent;
  lang: SocialLanguage;
  /** The text as composed for the target */
  text: string;
  /** The link the text would carry ({url} filled in) */
  url: string;
  preview: SocialPreview | null | undefined;
  fromSample: boolean;
  /** How many images the post goes out with (cards, photos) */
  imageCount: number;
}): PreviewShape {
  const { target, event, lang, text, url, preview, fromSample, imageCount } = input;
  if (target.format === 'video' && (event === 'video' || event === 'short')) return { kind: 'video' };
  const item = fromSample ? undefined : preview?.items[event];
  const side = item?.byLanguage?.[lang];
  const cover = fromSample ? undefined : (side?.cover ?? item?.cover);
  const card = fromSample ? preview?.channelCard?.[lang] : (side?.card ?? item?.card)?.[lang];
  if (imageCount > 0) return { kind: 'images', ...(cover ? { image: cover } : {}) };
  const hasLink = !!url && text.includes(url);
  if (target.network === 'telegram') {
    if (cover) {
      const rules = SOCIAL_NETWORK_RULES.telegram;
      const captionLength = measureText(rules, text.trim());
      return { kind: 'photo', image: cover, reply: captionLength > rules.maxCaption, captionLength, captionLimit: rules.maxCaption };
    }
    return hasLink ? { kind: 'pageCard', ...(card ? { image: card } : {}) } : { kind: 'none' };
  }
  if (!hasLink) return { kind: 'none' };
  if (target.network === 'bluesky') return { kind: 'uploadedCard', ...(cover ? { image: cover } : {}) };
  return { kind: 'pageCard', ...(card ? { image: card } : {}) };
}
