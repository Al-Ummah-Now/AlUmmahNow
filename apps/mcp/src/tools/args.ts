/**
 * Arguments every tool shares (wiki AUN-AGENTS §5.1–5.2).
 */
import { z } from 'zod';

export const channelIdArg = z
	.string()
	.min(1)
	.max(80)
	.optional()
	.describe('Channel to act as (id or @handle). Leave out when the person has one channel; with several, they are asked.');

export const idempotencyArg = z
	.string()
	.regex(/^[A-Za-z0-9._:-]{1,128}$/)
	.optional()
	.describe('Repeat a call safely: the same key with the same arguments returns the first result for 24 hours.');

export const confirmTokenArg = z
	.string()
	.max(64)
	.optional()
	.describe('Only when a previous call answered confirmation_required: pass its confirm_token after the person agreed.');

export const localizedText = z
	.object({ en: z.string().max(5000).optional(), ar: z.string().max(5000).optional() })
	.optional();
