/** The text of a comment on a post, as it is accepted and stored: the same for a new comment and an edited one. */
import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';

// Allows basic formatting while preventing XSS attacks
const sanitizeOptions = {
	allowedTags: ['b', 'i', 'em', 'strong', 'a', 'p', 'br'],
	allowedAttributes: { a: ['href'] },
	allowedSchemes: ['http', 'https'],
	disallowedTagsMode: 'discard' as const,
};

export const postCommentTextSchema = z
	.string()
	.min(1, 'Comment cannot be empty')
	.max(10000, 'Comment cannot exceed 10,000 characters')
	.transform((val) => val.trim());

export const cleanPostCommentText = (text: string): string => sanitizeHtml(text, sanitizeOptions);
