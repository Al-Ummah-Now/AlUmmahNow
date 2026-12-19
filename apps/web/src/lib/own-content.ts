/** The signed-in person: their account id and every channel they own or hold a role on (the account menu's list). */
export interface ContentViewer {
  id?: string | null;
  channels?: ReadonlyArray<{ id: string }> | null;
}

/** Who wrote something: the person's account, and the channel they wrote it as (null when as themselves). */
export interface ContentAuthor {
  userId?: string | null;
  channelId?: string | null;
}

/**
 * The viewer's own content: written by their account (as themselves or as any channel), or by a channel they manage,
 * whoever on the channel wrote it. Own content never offers Report or Block; Edit stays with the writer, as the
 * server allows.
 */
export function isOwnContent(viewer: ContentViewer | null | undefined, author: ContentAuthor): boolean {
  if (!viewer?.id) return false;
  if (author.userId && author.userId === viewer.id) return true;
  return !!author.channelId && !!viewer.channels?.some((channel) => channel.id === author.channelId);
}
