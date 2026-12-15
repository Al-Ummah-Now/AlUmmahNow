import type { LiveChatMessage } from '@al-ummah/shared-types';

/**
 * The name a chat message shows: the page language's when its author posted as a channel with names
 * per language, else the name as sent. Its avatar letter comes from this same name.
 */
export function chatAuthorName(message: Pick<LiveChatMessage, 'authorName' | 'authorNameLocalized'>, lang: string): string {
  return message.authorNameLocalized?.[lang] || message.authorName;
}
