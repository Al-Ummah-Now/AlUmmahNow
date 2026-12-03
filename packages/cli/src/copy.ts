/**
 * What `aun` says, in English and Arabic. The language is --lang, else AUN_LANG, else the system
 * locale (LC_ALL, LC_MESSAGES, LANG): Arabic when it starts with "ar". Numbers in Arabic use ٠–٩.
 * Error messages from the API come already localized (X-App-Locale).
 */
export type Lang = 'en' | 'ar';

const EN = {
	signed_in: 'Signed in to {env} as {who} (profile {profile}).',
	signed_in_mcp: 'Signed in for agents (aun mcp) to {env} as {who} (profile {profile}).',
	open_browser: 'Opening your browser to sign in. If it does not open, go to:\n{url}',
	waiting_sign_in: 'Waiting for you to finish signing in…',
	sign_in_timeout: 'Sign-in timed out. Run the command again.',
	sign_in_refused: 'Sign-in did not finish: {reason}',
	sign_in_state: 'Sign-in did not finish: the answer did not match this request. Run the command again.',
	browser_done_title: 'You can close this tab',
	browser_done_body: 'aun is signed in. Go back to your terminal.',
	browser_failed_title: 'Sign-in did not finish',
	browser_failed_body: 'Go back to your terminal for details.',
	not_signed_in: 'Not signed in (profile {profile}). Run: aun auth login{flags}',
	session_ended: 'Your sign-in has ended (profile {profile}). Run: aun auth login{flags}',
	signed_out: 'Signed out (profile {profile}).',
	signed_out_none: 'Nothing to sign out of (profile {profile}).',
	store_unavailable:
		'There is no safe place to keep your sign-in on this computer: no keychain was found, and AUN_KEYRING_PASSPHRASE is not set. Set AUN_KEYRING_PASSPHRASE to keep it in an encrypted file.',
	store_wrong_passphrase: 'The saved sign-in could not be opened with AUN_KEYRING_PASSPHRASE.',
	store_failed: 'Your sign-in could not be saved: {reason}',
	channel_required: 'You can act as several channels. Pick one with --channel <id|@handle> (or AUN_CHANNEL):',
	channel_unknown: 'You cannot act as channel {channel}. Your channels:',
	no_channels: 'You have no channels yet.',
	confirm_prompt: '{message}\nType yes to continue: ',
	confirm_needed: '{message}\nRun it again with --yes to confirm.',
	cancelled: 'Cancelled. Nothing changed.',
	unknown_command: 'Unknown command: {command}. See: aun help',
	bad_usage: '{problem}. See: aun help {command}',
	missing_arg: 'Missing {what}',
	bad_env: 'Unknown environment {env}: use production, stage or qa',
	network_error: 'Al Ummah Now could not be reached. Check your connection and try again.',
	upload_progress: 'Uploaded {done} of {total} ({pct}%)',
	upload_done: 'Uploaded. Video {id} is processing. Follow it with: aun videos status {id}',
	upload_resumed: 'Resuming at {done} of {total}.',
	upload_failed: 'The upload stopped: {reason}. Run the same command again to resume.',
	file_unreadable: 'Cannot read {file}: {reason}',
	file_type: 'Unsupported file type for {file}. Use MP4, MOV, M4V, WebM, MKV or AVI.',
	pull_started: 'Copying the video from the link. Video {id}. Follow it with: aun videos status {id}',
	thumbnail_done: 'Thumbnail set for video {id}.',
	mcp_needs_login: 'aun mcp needs its own sign-in for agents. Run: aun auth login --mcp{flags}',
	mcp_ready: 'aun mcp: bridging stdio to {url}',
	whoami_user: 'Signed in as {who}',
	whoami_env: 'Environment: {env} (profile {profile})',
	whoami_scopes: 'Allowed: {scopes}',
	whoami_channels: 'Channels: {count}',
	whoami_mcp: 'Agents (aun mcp): {state}',
	state_signed_in: 'signed in',
	state_signed_out: 'not signed in',
	col_id: 'ID',
	col_handle: 'Handle',
	col_name: 'Name',
	col_role: 'Your role',
	col_status: 'Status',
	col_title: 'Title',
	main_channel: 'main',
	json_file_bad: 'Cannot use {file}: {reason}',
	channel_created: 'Channel {name} created.',
	channel_updated: 'Channel {name} updated.',
	owner_role_refused: 'Nobody can be made owner here. Ownership moves only with: aun channels transfer offer',
	done: 'Done.',
	invite_unknown: '{id} is not one of your invitations. See: aun channels invites list',
	type_handle: 'Type the channel handle ({handle}) to confirm the move: ',
	batch_done: 'Uploaded {count} videos. They are processing.',
	batch_deferred: '{count} files are over your upload limit for now. Upload them again after {at}:',
	thumbnail_bad: 'Cannot use {file} as a thumbnail: use a JPEG, PNG or WebP image of 2 MB at most.',
	status_uploading: 'uploading',
	status_processing: 'processing',
	status_ready: 'ready',
	status_failed: 'failed',
	status_deleted: 'deleted',
	help: `aun: Al Ummah Now Studio from your terminal or an AI agent.

Sign-in
  aun auth login [--mcp] [--env production|stage|qa] [--scope "<scopes>"]
  aun auth logout [--mcp]
  aun auth whoami

Channels
  aun channels list
  aun channels get [<id|@handle>]
  aun channels create --name <name> [--name-en <t>] [--name-ar <t>] [--description <t>]
  aun channels update [<id|@handle>] [--name <t>] [--description <t>] [--handle <h>] [--link "Title=https://…"]
                      [--contact-email <e>] [--location <t>] [--default-tab <tab>] [--allow-downloads|--no-allow-downloads]
  aun channels members list [<id|@handle>] [--include-activity]
  aun channels members invite --role admin|editor|moderator (--handle <@h> | --email <e>)
  aun channels members set-role <userId> --role admin|editor|moderator
  aun channels members remove <userId>
  aun channels members cancel-invite <inviteId>
  aun channels invites list | accept <inviteId> | decline <inviteId>
  aun channels transfer status | receivers [--query <t>] | offers [--side received|sent] | get <offerId>
  aun channels transfer offer --to <userId> [--confirm-handle <@handle>] [--keep-contact-email]
  aun channels transfer cancel|accept|decline <offerId>
  aun studio brand-kit get | update --file <brand-kit.json> | assets | asset <id> | delete-asset <id>
  aun defaults list | get <id> | create --name <n> --file <template.json> [--default]
  aun defaults update <id> [--name <n>] [--file <template.json>] | delete <id> | set-default <id>

Videos
  aun videos upload <file> [--title <t>] [--description <t>] [--tags <a,b>] [--visibility public|unlisted|private]
                    [--draft] [--short] [--category <c>] [--title-en <t>] [--title-ar <t>]
  aun videos batch-upload <files…> [same options, titles come from the file names]
  aun videos pull <https-url> --title <t> [same options]
  aun videos status <videoId> [--resume]
  aun videos thumbnail <videoId> <image file or https URL>

Agents
  aun mcp                  stdio MCP server for agents, bridged to the agent connector

Options for every command
  --channel <id|@handle>   the channel to act as (or AUN_CHANNEL)
  --profile <name>         a saved sign-in (or AUN_PROFILE; default "default")
  --json                   output as JSON
  --lang en|ar             language (or AUN_LANG)
  --yes                    confirm a change without asking
  --verbose                details on stderr

Exit codes: 0 done, 1 failed, 2 needs a choice or a fix to the command.`,
} as const;

export type CopyKey = keyof typeof EN;

const AR: Record<CopyKey, string> = {
	signed_in: 'تم تسجيل الدخول إلى {env} باسم {who} (الملف الشخصي {profile}).',
	signed_in_mcp: 'تم تسجيل الدخول للوكلاء (aun mcp) إلى {env} باسم {who} (الملف الشخصي {profile}).',
	open_browser: 'يُفتح المتصفح لتسجيل الدخول. إن لم يُفتح، اذهب إلى:\n{url}',
	waiting_sign_in: 'بانتظار إكمالك تسجيل الدخول…',
	sign_in_timeout: 'انتهت مهلة تسجيل الدخول. شغّل الأمر مرة أخرى.',
	sign_in_refused: 'لم يكتمل تسجيل الدخول: {reason}',
	sign_in_state: 'لم يكتمل تسجيل الدخول: الرد لا يطابق هذا الطلب. شغّل الأمر مرة أخرى.',
	browser_done_title: 'يمكنك إغلاق هذه الصفحة',
	browser_done_body: 'تم تسجيل دخول aun. عُد إلى الطرفية.',
	browser_failed_title: 'لم يكتمل تسجيل الدخول',
	browser_failed_body: 'عُد إلى الطرفية لمعرفة التفاصيل.',
	not_signed_in: 'لم تسجّل الدخول (الملف الشخصي {profile}). شغّل: aun auth login{flags}',
	session_ended: 'انتهى تسجيل دخولك (الملف الشخصي {profile}). شغّل: aun auth login{flags}',
	signed_out: 'تم تسجيل الخروج (الملف الشخصي {profile}).',
	signed_out_none: 'لا يوجد تسجيل دخول للخروج منه (الملف الشخصي {profile}).',
	store_unavailable:
		'لا يوجد مكان آمن لحفظ تسجيل دخولك على هذا الجهاز: لم يُعثر على سلسلة مفاتيح، والمتغير AUN_KEYRING_PASSPHRASE غير مضبوط. اضبط AUN_KEYRING_PASSPHRASE لحفظه في ملف مشفّر.',
	store_wrong_passphrase: 'تعذّر فتح تسجيل الدخول المحفوظ بعبارة المرور AUN_KEYRING_PASSPHRASE.',
	store_failed: 'تعذّر حفظ تسجيل دخولك: {reason}',
	channel_required: 'يمكنك التصرف باسم عدة قنوات. اختر واحدة بالخيار --channel <المعرّف|@الاسم> (أو AUN_CHANNEL):',
	channel_unknown: 'لا يمكنك التصرف باسم القناة {channel}. قنواتك:',
	no_channels: 'ليست لديك قنوات بعد.',
	confirm_prompt: '{message}\nاكتب yes للمتابعة: ',
	confirm_needed: '{message}\nشغّله مرة أخرى مع --yes للتأكيد.',
	cancelled: 'أُلغي. لم يتغير شيء.',
	unknown_command: 'أمر غير معروف: {command}. انظر: aun help',
	bad_usage: '{problem}. انظر: aun help {command}',
	missing_arg: 'ينقص {what}',
	bad_env: 'بيئة غير معروفة {env}: استخدم production أو stage أو qa',
	network_error: 'تعذّر الوصول إلى الأمة الآن. تحقق من اتصالك وحاول مرة أخرى.',
	upload_progress: 'رُفع {done} من {total} ({pct}٪)',
	upload_done: 'اكتمل الرفع. المرئي {id} قيد المعالجة. تابعه بالأمر: aun videos status {id}',
	upload_resumed: 'يُستأنف من {done} من {total}.',
	upload_failed: 'توقف الرفع: {reason}. شغّل الأمر نفسه مرة أخرى للاستئناف.',
	file_unreadable: 'تعذّرت قراءة {file}: {reason}',
	file_type: 'نوع الملف {file} غير مدعوم. استخدم MP4 أو MOV أو M4V أو WebM أو MKV أو AVI.',
	pull_started: 'يُنسخ المرئي من الرابط. المرئي {id}. تابعه بالأمر: aun videos status {id}',
	thumbnail_done: 'عُيّنت الصورة المصغّرة للمرئي {id}.',
	mcp_needs_login: 'يحتاج aun mcp إلى تسجيل دخول خاص بالوكلاء. شغّل: aun auth login --mcp{flags}',
	mcp_ready: 'aun mcp: ربط الإدخال والإخراج القياسيين بالعنوان {url}',
	whoami_user: 'مسجّل الدخول باسم {who}',
	whoami_env: 'البيئة: {env} (الملف الشخصي {profile})',
	whoami_scopes: 'المسموح: {scopes}',
	whoami_channels: 'القنوات: {count}',
	whoami_mcp: 'الوكلاء (aun mcp): {state}',
	state_signed_in: 'مسجّل الدخول',
	state_signed_out: 'غير مسجّل الدخول',
	col_id: 'المعرّف',
	col_handle: 'الاسم المعرِّف',
	col_name: 'الاسم',
	col_role: 'دورك',
	col_status: 'الحالة',
	col_title: 'العنوان',
	main_channel: 'الرئيسية',
	json_file_bad: 'تعذّر استخدام {file}: {reason}',
	channel_created: 'أُنشئت القناة {name}.',
	channel_updated: 'عُدّلت القناة {name}.',
	owner_role_refused: 'لا يمكن جعل أحد مالكًا من هنا. تُنقل الملكية فقط بالأمر: aun channels transfer offer',
	done: 'تم.',
	invite_unknown: '{id} ليست من دعواتك. انظر: aun channels invites list',
	type_handle: 'اكتب معرّف القناة ({handle}) لتأكيد النقل: ',
	batch_done: 'رُفع {count} من المرئيات، وهي قيد المعالجة.',
	batch_deferred: '{count} من الملفات تتجاوز حد الرفع لديك الآن. ارفعها مرة أخرى بعد {at}:',
	thumbnail_bad: 'تعذّر استخدام {file} صورةً مصغّرة: استخدم صورة JPEG أو PNG أو WebP لا تتجاوز ٢ ميجابايت.',
	status_uploading: 'جارٍ الرفع',
	status_processing: 'قيد المعالجة',
	status_ready: 'جاهز',
	status_failed: 'أخفق',
	status_deleted: 'محذوف',
	help: `aun: استوديو الأمة الآن من الطرفية أو من وكيل ذكاء اصطناعي.

تسجيل الدخول
  aun auth login [--mcp] [--env production|stage|qa] [--scope "<الصلاحيات>"]
  aun auth logout [--mcp]
  aun auth whoami

القنوات
  aun channels list
  aun channels get [<المعرّف|@الاسم>]
  aun channels create --name <الاسم> [--name-en <نص>] [--name-ar <نص>] [--description <نص>]
  aun channels update [<المعرّف|@الاسم>] [--name <نص>] [--description <نص>] [--handle <الاسم>] [--link "العنوان=https://…"]
                      [--contact-email <البريد>] [--location <نص>] [--default-tab <التبويب>] [--allow-downloads|--no-allow-downloads]
  aun channels members list [<المعرّف|@الاسم>] [--include-activity]
  aun channels members invite --role admin|editor|moderator (--handle <@الاسم> | --email <البريد>)
  aun channels members set-role <معرّف-المستخدم> --role admin|editor|moderator
  aun channels members remove <معرّف-المستخدم>
  aun channels members cancel-invite <معرّف-الدعوة>
  aun channels invites list | accept <معرّف-الدعوة> | decline <معرّف-الدعوة>
  aun channels transfer status | receivers [--query <نص>] | offers [--side received|sent] | get <معرّف-العرض>
  aun channels transfer offer --to <معرّف-المستخدم> [--confirm-handle <@الاسم>] [--keep-contact-email]
  aun channels transfer cancel|accept|decline <معرّف-العرض>
  aun studio brand-kit get | update --file <brand-kit.json> | assets | asset <المعرّف> | delete-asset <المعرّف>
  aun defaults list | get <المعرّف> | create --name <الاسم> --file <template.json> [--default]
  aun defaults update <المعرّف> [--name <الاسم>] [--file <template.json>] | delete <المعرّف> | set-default <المعرّف>

المرئيات
  aun videos upload <الملف> [--title <نص>] [--description <نص>] [--tags <أ,ب>] [--visibility public|unlisted|private]
                    [--draft] [--short] [--category <الفئة>] [--title-en <نص>] [--title-ar <نص>]
  aun videos batch-upload <الملفات…> [الخيارات نفسها، والعناوين من أسماء الملفات]
  aun videos pull <رابط-https> --title <نص> [الخيارات نفسها]
  aun videos status <معرّف-المرئي> [--resume]
  aun videos thumbnail <معرّف-المرئي> <ملف صورة أو رابط https>

الوكلاء
  aun mcp                  خادم MCP عبر الإدخال والإخراج القياسيين للوكلاء، موصول بموصّل الوكلاء

خيارات لكل الأوامر
  --channel <المعرّف|@الاسم>   القناة التي تتصرف باسمها (أو AUN_CHANNEL)
  --profile <الاسم>           تسجيل دخول محفوظ (أو AUN_PROFILE، والافتراضي "default")
  --json                      المخرجات بصيغة JSON
  --lang en|ar                اللغة (أو AUN_LANG)
  --yes                       تأكيد التغيير دون سؤال
  --verbose                   تفاصيل على stderr

رموز الخروج: ٠ تم، ١ فشل، ٢ يحتاج اختيارًا أو تصحيح الأمر.`,
};

export const COPY: Record<Lang, Record<CopyKey, string>> = { en: EN, ar: AR };

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/** Western digits → Arabic-Indic for Arabic text (ids, URLs and handles are left as typed). */
export function arabicDigits(text: string): string {
	return text.replace(/[0-9]/g, (d) => AR_DIGITS[Number(d)]!);
}

/** A number for display: ٠–٩ in Arabic. */
export function fmtNumber(n: number, lang: Lang): string {
	const s = Number.isInteger(n) ? String(n) : n.toFixed(1);
	return lang === 'ar' ? arabicDigits(s) : s;
}

/** A message with {placeholders} filled. Values are inserted as given (callers format numbers). */
export function t(lang: Lang, key: CopyKey, vars: Record<string, string | number> = {}): string {
	return COPY[lang][key].replace(/\{(\w+)\}/g, (m, name: string) => {
		const v = vars[name];
		if (v === undefined) return m;
		return typeof v === 'number' ? fmtNumber(v, lang) : v;
	});
}

export function langFrom(flag: string | undefined, env: Readonly<Record<string, string | undefined>>): Lang {
	const pick = (flag || env.AUN_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
	return pick.startsWith('ar') ? 'ar' : 'en';
}
