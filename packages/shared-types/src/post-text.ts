/**
 * The text of community posts of every kind: the post's own text, and a poll's or quiz's question, options and
 * explanation. It is plain text.
 *
 * Stored as typed with its markup characters escaped (as posts always were), and turned back once when it is read,
 * so posts stored earlier show right too. The result is to be shown as text, never as HTML.
 */
import { shownPostCommentText, storedPostCommentText } from './post-comment';
import { splitQafQuotes, writeQafQuote } from './qaf';

/** The stored form of a poll's or quiz's question, option or explanation. */
export const storedAskedText = storedPostCommentText;

/** The stored form of a post's own text. A quotation from a source keeps its Markdown, whose text is encoded already. */
export function storedPostText(typed: string): string {
  return splitQafQuotes(typed)
    .map(({ source, quote }) => (quote ? writeQafQuote(quote.text, quote.label, quote.url) : storedPostCommentText(source)))
    .join('');
}

/** A post's stored text as it was typed. */
export const shownPostText = shownPostCommentText;

type Option = { text?: string };
type Asked = { question?: string; options?: Option[]; explanation?: string };

function shownAsked<T extends Asked>(asked: T): T {
  const out = { ...asked };
  if (typeof out.question === 'string') out.question = shownPostCommentText(out.question);
  if (typeof out.explanation === 'string') out.explanation = shownPostCommentText(out.explanation);
  if (Array.isArray(out.options)) out.options = out.options.map((o) => (typeof o?.text === 'string' ? { ...o, text: shownPostCommentText(o.text) } : o));
  return out;
}

/** A stored post, of any kind, as it is sent to readers. A copy, made once per answer. That an edit of it waits is not for readers. */
export function shownPost<T extends { type?: unknown; content?: unknown; poll?: unknown; quiz?: unknown }>(stored: T): T {
  const { editReview: _editReview, ...post } = stored as T & { editReview?: unknown };
  return {
    ...(post as unknown as T),
    ...(typeof post.content === 'string' ? { content: shownPostText(post.content) } : {}),
    ...(post.poll ? { poll: shownAsked(post.poll as Asked) } : {}),
    ...(post.quiz ? { quiz: shownAsked(post.quiz as Asked) } : {}),
  };
}
