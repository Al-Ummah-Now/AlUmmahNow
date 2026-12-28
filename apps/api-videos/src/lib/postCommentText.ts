/** The text of a comment on a post, as it is accepted: the same for a new comment and an edited one. Kept as typed (shared-types storedPostCommentText). */
import { z } from 'zod';

export const postCommentTextSchema = z
	.string()
	.trim()
	.min(1, 'Comment cannot be empty')
	.max(10000, 'Comment cannot exceed 10,000 characters');
