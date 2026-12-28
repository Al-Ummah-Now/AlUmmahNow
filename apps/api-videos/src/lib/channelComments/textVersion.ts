/** The API's words for approving the text that was read (lib/channelComments/moderation.ts). */
import { z } from 'zod';

export const TextVersion = z
	.string()
	.max(64)
	.optional()
	.describe("The `textVersion` of the waiting text that was read. If the writer changed the text since, nothing changes and the answer is `text_changed` with the text that waits now (`current`). Without it, the text that waits now is acted on");

/** The text that waits now, in a refusal. */
export const CurrentText = z.object({
	text: z.string(),
	publicText: z.string().optional().describe("Set when the comment is public with this text, and `text` is its writer's new one"),
	textVersion: z.string(),
});

export const TextChangedResponse = {
	description: 'The text changed since it was read (`text_changed`, with the text that waits now)',
	content: { 'application/json': { schema: z.object({ success: z.boolean(), error: z.string(), current: CurrentText.optional() }) } },
};
