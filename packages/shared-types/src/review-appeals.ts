/**
 * An appeal is a content_reviews row of its own that points at the review it is about (`appeal_of`), which may be an
 * appeal too. It is handled as that review was (docs/specs/VIDEO-REVIEW.md §6), so its readers ask about the whole
 * line, never about the row alone. `UNION` ends a line whose rows point at each other.
 */

/** The rows above `start` (an expression: the id of the first), as `line(id, up, <columns>)`. */
const lineSql = (start: string, columns: string[] = []): string => {
  const read = ['id', 'appeal_of', ...columns].map((c) => `o.${c}`).join(', ');
  return `WITH RECURSIVE line(${['id', 'up', ...columns].join(', ')}) AS (SELECT ${read} FROM content_reviews o WHERE o.id = ${start} UNION SELECT ${read} FROM line JOIN content_reviews o ON o.id = line.up)`;
};

const markedSql = (a: string, column: 'escalate' | 'nsfw'): string =>
  `(${a}.${column} <> 0 OR (${a}.appeal_of IS NOT NULL AND EXISTS (${lineSql(`${a}.appeal_of`, [column])} SELECT 1 FROM line WHERE line.${column} <> 0)))`;

/** SQL: the content_reviews row (alias `a`) is escalated, or is an appeal of one that is. 0 or 1. */
export const escalatedReviewSql = (a: string): string => markedSql(a, 'escalate');

/** SQL: the content_reviews row (alias `a`) is marked not safe for work, or is an appeal of one that is. 0 or 1. */
export const nsfwReviewSql = (a: string): string => markedSql(a, 'nsfw');

/** SQL: the ids of a review and of the ones it appeals. `id`: an expression, or `?`. The findings are the first one's. */
export const reviewLineSql = (id: string): string => `(${lineSql(id)} SELECT line.id FROM line)`;
