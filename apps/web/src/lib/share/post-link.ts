import { PostStatus, PostVisibility, type CommunityPost } from '@al-ummah/shared-types';
import { shareLink } from './short-link';

/**
 * The link Share and Copy link give for a community post. A published post for everyone: the short link
 * (alummahnow.link/p/<id>, wiki AUN-SHORT-LINKS), else its own page. Any other post (for subscribers, or not
 * out yet): its own page, which opens it for whoever may see it. The short link is looked up signed out, so
 * it finds public posts only.
 */
export function postLink(post: Pick<CommunityPost, 'id'> & Partial<Pick<CommunityPost, 'status' | 'visibility'>>, locale: string): string {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const page = `${origin}/${locale === 'ar' ? 'ar' : 'en'}/post/${encodeURIComponent(post.id)}`;
  const isPublic = (post.visibility || PostVisibility.PUBLIC) === PostVisibility.PUBLIC && (post.status || PostStatus.PUBLISHED) === PostStatus.PUBLISHED;
  return isPublic ? shareLink({ kind: 'post', id: post.id }, page, { locale }) : page;
}
