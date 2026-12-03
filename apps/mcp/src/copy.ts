/**
 * The MCP server's own words (en + ar; wiki AUN-AGENTS §7.2–7.3): questions, round-trip
 * instructions and refusals the server itself writes. API errors come with their own localized
 * message (shared-types api-error.ts); confirmations shared with the CLI live in agent-copy.ts.
 * Arabic numbers are written with ٠–٩, «مرئي / مرئيات» for video.
 */
import { formatNumber } from '@al-ummah/shared-types';
import type { Lang } from './tools/types';

export const SERVER_COPY = Object.freeze({
	choose_channel: { en: 'Which channel should this act as?', ar: 'باسم أي قناة يتم هذا الإجراء؟' },
	channel_field: { en: 'Channel', ar: 'القناة' },
	confirm_field: { en: 'Go ahead', ar: 'المتابعة' },
	channel_required: {
		en: 'You can act as more than one channel. Call again with channel_id set to one of: {list}.',
		ar: 'يمكنك العمل باسم أكثر من قناة. أعد الاستدعاء مع channel_id بإحدى القيم: {list}.',
	},
	channel_not_yours: {
		en: 'You can’t act as that channel. Use aun_list_channels to see the channels you can act as.',
		ar: 'لا يمكنك العمل باسم هذه القناة. استخدم aun_list_channels لمعرفة القنوات التي يمكنك العمل باسمها.',
	},
	no_channel: { en: 'You don’t have a channel to act as yet.', ar: 'ليست لديك قناة تعمل باسمها بعد.' },
	confirm_needed: {
		en: '{message} To go ahead, call this tool again with the same arguments and confirm_token {token} within {minutes} minutes.',
		ar: '{message} للمتابعة، استدعِ هذه الأداة مرة أخرى بالمعطيات نفسها مع confirm_token {token} خلال {minutes} دقائق.',
	},
	confirm_unavailable: {
		en: 'This action needs your confirmation, which this connection can’t ask for right now. Try again in a few minutes.',
		ar: 'يحتاج هذا الإجراء إلى تأكيدك، وهذا الاتصال لا يستطيع طلبه الآن. حاول مرة أخرى بعد دقائق.',
	},
	cancelled: { en: 'Nothing was changed: the action wasn’t confirmed.', ar: 'لم يتغيّر شيء: لم يتم تأكيد الإجراء.' },
	idempotency_conflict: {
		en: 'This idempotency_key was already used with other arguments. Use a new key for a new action.',
		ar: 'سبق استخدام مفتاح idempotency_key هذا بمعطيات أخرى. استخدم مفتاحًا جديدًا لكل إجراء جديد.',
	},
	invalid_arguments: { en: 'The arguments are not valid: {issues}', ar: 'المعطيات غير صالحة: {issues}' },
	insufficient_scope: {
		en: 'This app’s access doesn’t include {scope}. Approve the wider access when you are asked, then try again.',
		ar: 'لا يشمل وصول هذا التطبيق الصلاحية {scope}. وافق على الوصول الأوسع عند طلبه، ثم أعد المحاولة.',
	},
	connect_again: {
		en: 'Your connection to Al Ummah Now has ended. Connect again to continue.',
		ar: 'انتهى اتصالك بالأمة الآن. اتصل مرة أخرى للمتابعة.',
	},
	upload_bytes_hint: {
		en: 'The upload is ready for its file. Send the file with the aun CLI (aun videos upload) or Studio; a link can be pulled with aun_pull_video_from_url instead.',
		ar: 'أصبح الرفع جاهزًا لاستقبال الملف. أرسل الملف بأداة aun (aun videos upload) أو من الاستوديو، ويمكن سحب رابط مباشر بالأداة aun_pull_video_from_url بدلًا من ذلك.',
	},
	audio_bytes_hint: {
		en: 'The audio track is ready for its file. Send it with the aun CLI: aun videos audio upload <video id> <track id> <file>.',
		ar: 'أصبح المسار الصوتي جاهزًا لاستقبال ملفه. أرسله بأداة aun: aun videos audio upload <معرّف المرئي> <معرّف المسار> <الملف>.',
	},
	captions_too_large: {
		en: 'The captions are too large: a caption file can be 1 MB at most.',
		ar: 'الترجمات كبيرة جدًا: لا يتجاوز ملف الترجمة ١ ميجابايت.',
	},
	thumbnail_fetch_failed: {
		en: 'The image link couldn’t be used: it must be a public HTTPS link to a JPEG, PNG or WebP image of 2 MB or less.',
		ar: 'تعذّر استخدام رابط الصورة: يجب أن يكون رابط HTTPS عامًا لصورة JPEG أو PNG أو WebP لا يتجاوز حجمها ٢ ميجابايت.',
	},
	owner_role_refused: {
		en: 'Agents can’t make anyone a channel owner. Ownership moves only through a move offer.',
		ar: 'لا يستطيع الوكلاء جعل أي شخص مالكًا للقناة. تنتقل الملكية فقط عبر عرض نقل.',
	},
} as const satisfies Record<string, Record<Lang, string>>);

export type ServerCopyKey = keyof typeof SERVER_COPY;

export function copy(key: ServerCopyKey, lang: Lang, values: Record<string, string | number> = {}): string {
	return SERVER_COPY[key][lang].replace(/\{([a-zA-Z]+)\}/g, (whole, name: string) => {
		const value = values[name];
		if (value === undefined) return whole;
		return typeof value === 'number' ? formatNumber(lang, value, { useGrouping: false }) : value;
	});
}
