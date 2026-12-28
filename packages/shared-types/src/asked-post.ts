/**
 * The text of polls and quizzes: the question, the options, a quiz's explanation, and the post's own text (which
 * repeats the question). It is plain text, unlike the text of other posts, which may hold formatting.
 *
 * Stored as typed with its markup characters escaped (as posts always were), and turned back once when it is read,
 * so posts stored earlier show right too. The result is to be shown as text, never as HTML.
 */
import { shownPostCommentText, storedPostCommentText } from './post-comment';

export const isAskedPost = (type: unknown): boolean => type === 'poll' || type === 'quiz';

/** The stored form of a poll's or quiz's text. */
export const storedAskedText = storedPostCommentText;

/** A post's stored text as it is shown: a poll's or quiz's as typed, any other post's unchanged. */
export function shownPostContent(type: unknown, content: string): string {
  return isAskedPost(type) ? shownPostCommentText(content) : content;
}

type Option = { text?: string };
type Asked = { question?: string; options?: Option[]; explanation?: string };

function shownAsked<T extends Asked>(asked: T): T {
  const out = { ...asked };
  if (typeof out.question === 'string') out.question = shownPostCommentText(out.question);
  if (typeof out.explanation === 'string') out.explanation = shownPostCommentText(out.explanation);
  if (Array.isArray(out.options)) out.options = out.options.map((o) => (typeof o?.text === 'string' ? { ...o, text: shownPostCommentText(o.text) } : o));
  return out;
}

/** A stored post as it is sent to readers. A copy, made once per answer; other kinds of post come back as they are. */
export function shownAskedPost<T extends { type?: unknown; content?: unknown; poll?: unknown; quiz?: unknown }>(post: T): T {
  if (!isAskedPost(post.type)) return post;
  return {
    ...post,
    ...(typeof post.content === 'string' ? { content: shownPostCommentText(post.content) } : {}),
    ...(post.poll ? { poll: shownAsked(post.poll as Asked) } : {}),
    ...(post.quiz ? { quiz: shownAsked(post.quiz as Asked) } : {}),
  };
}
