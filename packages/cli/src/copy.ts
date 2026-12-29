/**
 * What `aun` says, in English and Arabic. The language is --lang, else AUN_LANG, else the system
 * locale (LC_ALL, LC_MESSAGES, LANG): Arabic when it starts with "ar". Numbers in Arabic use ٠–٩.
 * Error messages from the API come already localized (X-App-Locale).
 */
import { fillTemplate } from '@al-ummah/shared-types';

export type Lang = 'en' | 'ar';

const EN = {
	signed_in: 'Signed in to {env} as {who} (profile {profile}).',
	signed_in_mcp: 'Signed in for agents (aun mcp) to {env} as {who} (profile {profile}).',
	open_browser: 'Opening your browser to sign in. If it does not open, go to:\n{url}',
	device_prompt: 'Open this link in any browser:\n{uri}\n\nThen enter this code: {code}',
	device_prompt_complete: 'Open this link in any browser:\n{uri}\n\nThen enter this code: {code}\n\nOr open directly:\n{complete}',
	device_unsupported: 'Device sign-in is not available for {env}.',
	device_expired: 'The sign-in code expired. Run the command again.',
	device_denied: 'Sign-in was denied.',
	device_cancelled: 'Sign-in cancelled.',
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
	bad_brand: 'Unknown brand {brand}: use one of {brands}',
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
	whoami_brand: 'Brand: {brand}',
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
	col_channel: 'Channel',
	col_sees_analytics: 'Sees analytics',
	yes: 'yes',
	no: 'no',
	collab_waiting: 'Waiting',
	collab_accepted: 'Accepted',
	collab_declined: 'Declined',
	collab_cancelled: 'Cancelled',
	collab_expired: 'Expired',
	collab_removed: 'Removed',
	collab_withdrawn: 'Left',
	collab_no_item: 'This video can’t be shown at the moment.',
	collaborator_unknown: '{id} is not a collaborator of this video. See: aun videos collaborators list <videoId>',
	collaborator_refused: '{id} can’t be invited to this video.',
	collaborators_not_all: 'One or more channels can’t be invited.',
	type_handle: 'Type the channel handle ({handle}) to confirm the move: ',
	batch_done: 'Uploaded {count} videos. They are processing.',
	batch_deferred: '{count} files are over your upload limit for now. Upload them again after {at}:',
	thumbnail_bad: 'Cannot use {file} as a thumbnail: use a JPEG, PNG or WebP image of 2 MB at most.',
	status_uploading: 'uploading',
	status_processing: 'processing',
	status_ready: 'ready',
	status_failed: 'failed',
	status_deleted: 'deleted',
	col_visibility: 'Visibility',
	col_chapters: 'Chapters',
	col_purge: 'Removed for good on',
	col_video: 'Video',
	col_at: 'At',
	col_note: 'Note',
	more_with_cursor: 'More: add --cursor {cursor}',
	video_updated: 'Video {id} updated.',
	no_chapters: 'No chapters.',
	chapters_bad_line: 'Cannot read line {line} of {file}. Write one chapter per line: 0:00 Title',
	chapters_title_too_long: 'The chapter title on line {line} of {file} is too long. A chapter title can have up to {max}.',
	chapters_need_end: 'The video’s length is not known yet. Give where the last chapter ends with --end <time>.',
	chapters_set: 'Set {count} chapters on video {id}.',
	audio_added: 'Audio track {id} added. It is processing.',
	published: 'Video {id} is published (pre-publication review still applies).',
	scheduled: 'Video {id} is scheduled for {at}.',
	schedule_cancelled: 'The schedule for video {id} is cancelled.',
	premiere_set: 'Video {id} premieres at {at}.',
	bulk_result: 'Changed {ok} of {total} videos.',
	bulk_undo_hint: 'To undo: aun videos bulk undo --operation {op} --ids {ids}',
	trashed: 'Video {id} is in Trash. Restore it within 30 days with: aun videos restore {id}',
	trashed_many: '{count} videos are in Trash. They can be restored for 30 days.',
	restored: 'Video {id} is restored.',
	appeal_sent: 'Your appeal for video {id} was sent to the reviewers.',
	resubmitted: 'Video {id} was sent for review again.',
	notes_exported: 'Notes saved to {file}.',
	scope_hint: 'Your sign-in doesn’t allow this. Sign in again and allow it: aun auth login{flags} --scope "{scopes}"',
	saved_to: 'Saved to {file}.',
	col_language: 'Language',
	default_track: 'default',
	no_captions: 'No captions yet.',
	captions_bad_file: 'Cannot use {file} as captions: use an .srt, .vtt or .sbv file of 16 MB at most.',
	captions_added: 'Captions in {language} added to video {id}.',
	captions_no_draft: 'There is no {language} version to publish.',
	col_version: 'Version',
	caption_published: 'viewers see it',
	caption_ready: 'not published',
	caption_in_progress: 'in progress',
	caption_failed: 'failed',
	captions_published: 'The {language} captions of video {id} are published.',
	caption_job_started: 'Started. Follow it with: aun captions list {id}',
	stream_key: 'Stream key',
	stream_key_hidden: 'The key is hidden. To show it: aun live ingest {id} --reveal-key',
	json_not_object: '{file} is not a JSON object.',
	post_media_bad: 'Cannot use {file}: use a JPEG, PNG, WebP or GIF image of {mb} MB at most.',
	post_created: 'Post created.',
	card_job_started: 'The card is being made. Follow it with: aun cards status {id}',
	no_data: 'No data for these dates.',
	open_link: 'Open this link to connect {label}, then finish in Studio:\n{url}',
	col_network: 'Network',
	no_social_accounts: 'No social accounts connected yet.',
	telegram_code: 'Add @{bot} to your Telegram channel or group, then post this code there: {code}',
	no_webhooks: 'No webhooks yet.',
	webhook_secret: 'Signing secret: {secret}',
	webhook_secret_hidden: 'The secret is hidden and is not shown again. To make a new one you can see: aun social webhooks rotate {id} --reveal-secret',
	site_changed: 'This was changed since you read it. Read it again (aun sites get / aun sites page get) and apply your change to the new version.',
	site_saved: 'Saved. The new etag is {etag}.',
	help: `aun: Al Ummah Now Studio from your terminal or an AI agent.

Sign-in
  aun auth login [--device] [--mcp] [--env production|stage|qa] [--scope "<scopes>"]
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
  aun videos list [--status <s>] [--search <t>] [--type all|videos|shorts] [--sort <s>] [--limit <n>] [--cursor <c>]
  aun videos list --summary | --trash
  aun videos get <videoId> [--chapters] [--recitation] [--schedule]
  aun videos update <videoId> [--title <t>] [--title-en <t>] [--title-ar <t>] [--description <t>] [--visibility <v>]
                    [--category <c>|none] [--tags <a,b>] [--language en|ar|ur|fr] [--comments on|held|off]
                    [--format short|video|auto] [--reciter-en <t>] [--reciter-ar <t>] [--riwayah <t>] [--no-reciter]
  aun videos chapters get <videoId> | set <videoId> --file <chapters.txt> [--end <time>]
  aun videos audio list|detect <videoId>
  aun videos audio add <videoId> (<audio file> | --stream <n>) --language <l> [--kind dub|commentary|description|original]
  aun videos audio upload <videoId> <trackId> <audio file> | update|retry|delete <videoId> <trackId>
  aun videos publish <videoId>
  aun videos schedule <videoId> --at <ISO time> [--timezone <zone>] [--notify] | <videoId> --cancel | list
  aun videos premiere <videoId> --at <ISO time> [--title <t>] [--event jumuah|taraweeh|conference|halqa] [--no-chat]
  aun videos bulk update --ids <a,b> [--visibility <v>] [--category <c>] [--add-tags <a,b>] [--remove-tags <a,b>]
  aun videos bulk undo --operation <id> --ids <a,b> | schedule --ids <a,b> --start-at <ISO time> [--interval <minutes>]
  aun videos bulk delete --ids <a,b> | restore --ids <a,b>
  aun videos delete <videoId>          to Trash; restore within 30 days
  aun videos restore <videoId>
  aun videos reprocess <videoId> | --all-failed
  aun videos review appeal <videoId> --message <why> | resubmit <videoId>

Collaborations
  aun videos collaborators list <videoId> [--kind video|stream]
  aun videos collaborators invite <videoId> <channelId|@handle…> [--share-analytics]
  aun videos collaborators remove <videoId> <channelId|@handle> | order <videoId> <channelId|@handle…>
  aun videos collaborators analytics <videoId> <channelId|@handle> --on|--off
  aun collaborations invitations | joined [--cursor <c>] | get|preview <collaborationId>
  aun collaborations accept|withdraw <collaborationId> | decline <collaborationId> [--refuse-channel]
  aun collaborations analytics <collaborationId> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
  aun collaborations settings [--who-can-invite anyone|subscribed|nobody] [--show-in-tabs yes|no] [--refuse <a,b>] [--allow <a,b>]

Captions
  aun captions list <videoId>
  aun captions download <videoId> --language <l> | --caption-version <versionId> [--format vtt|srt] [--draft] [--out <file>]
  aun captions upload <videoId> <file.srt|.vtt|.sbv> --language <l> [--label <t>] [--default]
  aun captions default|remove <videoId> --language <l>
  aun captions version get|publish|unpublish|delete <videoId> <versionId>
  aun captions draft get|publish|discard <videoId> --language <l>
  aun captions transcribe <videoId> --language <l>
  aun captions translate <videoId> --from <l> --to <l,l> [--caption-version <versionId>] | cancel <videoId> <jobId>
  aun captions titles status|suggest|dismiss <videoId> | apply <videoId> --title-ar <t> --title-en <t> [--expected <t>]
  aun channels quran get | catalog [--language <l>] | set --language <l> --translation <id> | reset --language <l>
  aun channels quran viewer-titles on|off

Playlists, live and comments
  aun playlists list [--search <t>] | get <id> | create --title <t> [--visibility <v>] | update <id> [--title <t>] | delete <id>
  aun playlists add|remove|reorder <id> --ids <a,b> | job <id> <jobId> [--retry]
  aun live list [--status <s>] | get <id> | create --title <t> [--at <ISO time>] [--event <e>] [--private] | update <id> […]
  aun live ingest <id> [--reveal-key] | start <id> | end <id> | delete <id>
  aun live chat list|held <id> | post <id> --text <t> | remove|restore|pin|unpin|block <id> <messageId>
  aun live chat settings <id> [--on|--off] [--slow-mode 0|5|10|30|60] [--hold none|basic|strict]
  aun comments inbox [--tab inbox|held|removed] | list <videoId> | reply <videoId> [<commentId>] --text <t>
  aun comments approve|hold|restore|pin|unpin|heart|unheart|delete <videoId> <commentId> | edit <videoId> <commentId> --text <t>
  aun comments approve <videoId> <commentId> --text-version <textVersion>   (only the text you read; see inbox --tab held --json)
  aun comments bulk --action <a> --items video:<videoId>:<commentId>[:<textVersion>],… | blocks | block|unblock <userId>

Posts, cards, analytics, import, social and sites
  aun posts list [--type <t>] [--status <s>] | get <postId> | delete <postId>
  aun posts create --text <t> [--images a.jpg,b.png | --gif f.gif | --video <id> | --link <url> | --question <q> --options a,b]
                   [--title <t>] [--locale en|ar] [--visibility public|subscribers] [--at <ISO time>]
  aun posts update <postId> [--text <t>] [--title <t>] [--visibility <v>] [--pinned on|off]
  aun cards available | preview|publish --quran 2:255 | --qaf <passageId> | --message <t> [--template <t>] [--format square|portrait] | status <jobId>
  aun analytics summary|metrics|channel|top | video|retention <videoId>  [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--format json|csv|table]
  aun import youtube available|status|connect [--captions] | get|start|cancel <importId> | select <importId> --items <a,b>
  aun import youtube retry <importId> <itemId> | link-back <importId> [--out <file.csv>]
  aun social overview | connect x|telegram|bluesky|mastodon [--handle <h>] [--instance <host>] | disconnect <accountId>
  aun social deliveries | retry <deliveryId> | share-kit <videoId> | account <accountId> --language en|ar
  aun social webhooks list | add --url <u> --events <a,b> [--reveal-secret] | update <id> [--on|--off] | delete|test|deliveries <id>
  aun social webhooks rotate <id> [--reveal-secret]
  aun sites get | update --file <settings.json> --etag <e> | preview [--file <settings.json>] | pages
  aun sites page get <id> | create --file <page.json> | update <id> --file <page.json> --etag <e> | restore <id> --revision <n> | delete <id>

Notes
  aun notes list [--video <id>] | add <videoId> --at <time> --text <t> | update <noteId> --at <time> --text <t>
  aun notes delete <noteId> | delete-all [--video <id>] | export [--video <id>] [--out <file.md>]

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
	device_prompt: 'افتح هذا الرابط في أي متصفح:\n{uri}\n\nثم أدخل هذا الرمز: {code}',
	device_prompt_complete: 'افتح هذا الرابط في أي متصفح:\n{uri}\n\nثم أدخل هذا الرمز: {code}\n\nأو افتح مباشرة:\n{complete}',
	device_unsupported: 'تسجيل الدخول عبر الجهاز غير متاح للبيئة {env}.',
	device_expired: 'انتهت صلاحية رمز تسجيل الدخول. شغّل الأمر مرة أخرى.',
	device_denied: 'رُفض تسجيل الدخول.',
	device_cancelled: 'أُلغي تسجيل الدخول.',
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
	bad_brand: 'علامة غير معروفة {brand}: استخدم إحدى {brands}',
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
	whoami_brand: 'العلامة: {brand}',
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
	col_channel: 'القناة',
	col_sees_analytics: 'ترى التحليلات',
	yes: 'نعم',
	no: 'لا',
	collab_waiting: 'بانتظار الرد',
	collab_accepted: 'قُبلت',
	collab_declined: 'رُفضت',
	collab_cancelled: 'أُلغيت',
	collab_expired: 'انتهت المهلة',
	collab_removed: 'أُزيلت',
	collab_withdrawn: 'انسحبت',
	collab_no_item: 'لا يمكن عرض هذا المرئي حاليًا.',
	collaborator_unknown: '{id} ليست من القنوات المتعاونة على هذا المرئي. انظر: aun videos collaborators list <معرّف-المرئي>',
	collaborator_refused: 'لا يمكن دعوة {id} إلى هذا المرئي.',
	collaborators_not_all: 'تعذّرت دعوة قناة أو أكثر.',
	type_handle: 'اكتب معرّف القناة ({handle}) لتأكيد النقل: ',
	batch_done: '{count, plural, one {رُفع مرئي واحد، وهو قيد المعالجة} two {رُفع مرئيان، وهما قيد المعالجة} few {رُفع # مرئيات، وهي قيد المعالجة} many {رُفع # مرئيًا، وهي قيد المعالجة} other {رُفع # مرئي، وهي قيد المعالجة}}.',
	batch_deferred: '{count, plural, one {ملف واحد يتجاوز} two {ملفان يتجاوزان} few {# ملفات تتجاوز} many {# ملفًا تتجاوز} other {# ملف تتجاوز}} حد الرفع لديك الآن. أعد الرفع بعد {at}:',
	thumbnail_bad: 'تعذّر استخدام {file} صورةً مصغّرة: استخدم صورة JPEG أو PNG أو WebP لا تتجاوز ٢ ميجابايت.',
	status_uploading: 'جارٍ الرفع',
	status_processing: 'قيد المعالجة',
	status_ready: 'جاهز',
	status_failed: 'أخفق',
	status_deleted: 'محذوف',
	col_visibility: 'الظهور',
	col_chapters: 'الفصول',
	col_purge: 'يُحذف نهائيًا في',
	col_video: 'المرئي',
	col_at: 'عند',
	col_note: 'الملاحظة',
	more_with_cursor: 'للمزيد: أضف --cursor {cursor}',
	video_updated: 'عُدّل المرئي {id}.',
	no_chapters: 'لا توجد فصول.',
	chapters_bad_line: 'تعذّرت قراءة السطر {line} من {file}. اكتب فصلًا واحدًا في كل سطر: 0:00 العنوان',
	chapters_title_too_long: 'عنوان الفصل في السطر {line} من {file} طويل جدًا. الحد الأقصى لعنوان الفصل {max}.',
	chapters_need_end: 'مدة المرئي غير معروفة بعد. حدّد نهاية الفصل الأخير بالخيار --end <الوقت>.',
	chapters_set: 'عُيّن {count, plural, one {فصل واحد} two {فصلان} few {# فصول} many {# فصلًا} other {# فصل}} للمرئي {id}.',
	audio_added: 'أُضيف المسار الصوتي {id}، وهو قيد المعالجة.',
	published: 'نُشر المرئي {id} (تظل المراجعة قبل النشر سارية).',
	scheduled: 'جُدول نشر المرئي {id} في {at}.',
	schedule_cancelled: 'أُلغيت جدولة المرئي {id}.',
	premiere_set: 'يُعرض المرئي {id} لأول مرة في {at}.',
	bulk_result: 'تغيّر {ok} من {total, plural, one {مرئي واحد} two {مرئيين} few {# مرئيات} many {# مرئيًا} other {# مرئي}}.',
	bulk_undo_hint: 'للتراجع: aun videos bulk undo --operation {op} --ids {ids}',
	trashed: 'المرئي {id} في سلة المهملات. استعده خلال ٣٠ يومًا بالأمر: aun videos restore {id}',
	trashed_many: '{count, plural, one {مرئي واحد} two {مرئيان} few {# مرئيات} many {# مرئيًا} other {# مرئي}} في سلة المهملات، وتمكن الاستعادة خلال ٣٠ يومًا.',
	restored: 'استُعيد المرئي {id}.',
	appeal_sent: 'أُرسل اعتراضك على المرئي {id} إلى المراجعين.',
	resubmitted: 'أُرسل المرئي {id} للمراجعة مرة أخرى.',
	notes_exported: 'حُفظت الملاحظات في {file}.',
	scope_hint: 'تسجيل دخولك لا يسمح بهذا. سجّل الدخول مرة أخرى واسمح به: aun auth login{flags} --scope "{scopes}"',
	saved_to: 'حُفظ في {file}.',
	col_language: 'اللغة',
	default_track: 'افتراضي',
	no_captions: 'لا توجد ترجمات بعد.',
	captions_bad_file: 'تعذّر استخدام {file} ملفَّ ترجمة: استخدم ملف ‎.srt أو ‎.vtt أو ‎.sbv لا يتجاوز ١٦ ميجابايت.',
	captions_added: 'أُضيفت الترجمة بلغة {language} إلى المرئي {id}.',
	captions_no_draft: 'لا توجد نسخة بلغة {language} لنشرها.',
	col_version: 'النسخة',
	caption_published: 'يراها المشاهدون',
	caption_ready: 'غير منشورة',
	caption_in_progress: 'قيد الإعداد',
	caption_failed: 'لم تنجح',
	captions_published: 'نُشرت ترجمة المرئي {id} بلغة {language}.',
	caption_job_started: 'بدأت المهمة. تابعها بالأمر: aun captions list {id}',
	stream_key: 'مفتاح البث',
	stream_key_hidden: 'المفتاح مخفي. لإظهاره: aun live ingest {id} --reveal-key',
	json_not_object: 'الملف {file} ليس كائن JSON.',
	post_media_bad: 'لا يمكن استخدام {file}: استخدم صورة JPEG أو PNG أو WebP أو GIF لا يتجاوز حجمها {mb} ميجابايت.',
	post_created: 'تم إنشاء المنشور.',
	card_job_started: 'يجري إعداد البطاقة. تابعها بالأمر: aun cards status {id}',
	no_data: 'لا توجد بيانات لهذه التواريخ.',
	open_link: 'افتح هذا الرابط لربط {label}، ثم أكمل الخطوات في الاستوديو:\n{url}',
	col_network: 'الشبكة',
	no_social_accounts: 'لم يُربط أي حساب تواصل بعد.',
	telegram_code: 'أضف @{bot} إلى قناتك أو مجموعتك على تيليجرام، ثم انشر فيها هذا الرمز: {code}',
	no_webhooks: 'لا توجد إشعارات تلقائية (Webhooks) بعد.',
	webhook_secret: 'سرّ التوقيع: {secret}',
	webhook_secret_hidden: 'السرّ مخفي ولن يظهر مرة أخرى. لإنشاء سرّ جديد يمكنك رؤيته: aun social webhooks rotate {id} --reveal-secret',
	site_changed: 'تغيّر هذا منذ قراءتك له. اقرأه مرة أخرى (aun sites get أو aun sites page get) وطبّق تعديلك على النسخة الجديدة.',
	site_saved: 'تم الحفظ. قيمة etag الجديدة {etag}.',
	help: `aun: استوديو الأمة الآن من الطرفية أو من وكيل ذكاء اصطناعي.

تسجيل الدخول
  aun auth login [--device] [--mcp] [--env production|stage|qa] [--scope "<الصلاحيات>"]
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
  aun videos list [--status <الحالة>] [--search <نص>] [--type all|videos|shorts] [--sort <الترتيب>] [--limit <العدد>] [--cursor <المؤشر>]
  aun videos list --summary | --trash
  aun videos get <معرّف-المرئي> [--chapters] [--recitation] [--schedule]
  aun videos update <معرّف-المرئي> [--title <نص>] [--title-en <نص>] [--title-ar <نص>] [--description <نص>] [--visibility <الظهور>]
                    [--category <الفئة>|none] [--tags <أ,ب>] [--language en|ar|ur|fr] [--comments on|held|off]
                    [--format short|video|auto] [--reciter-en <نص>] [--reciter-ar <نص>] [--riwayah <نص>] [--no-reciter]
  aun videos chapters get <معرّف-المرئي> | set <معرّف-المرئي> --file <chapters.txt> [--end <الوقت>]
  aun videos audio list|detect <معرّف-المرئي>
  aun videos audio add <معرّف-المرئي> (<ملف صوتي> | --stream <الرقم>) --language <اللغة> [--kind dub|commentary|description|original]
  aun videos audio upload <معرّف-المرئي> <معرّف-المسار> <ملف صوتي> | update|retry|delete <معرّف-المرئي> <معرّف-المسار>
  aun videos publish <معرّف-المرئي>
  aun videos schedule <معرّف-المرئي> --at <وقت ISO> [--timezone <المنطقة>] [--notify] | <معرّف-المرئي> --cancel | list
  aun videos premiere <معرّف-المرئي> --at <وقت ISO> [--title <نص>] [--event jumuah|taraweeh|conference|halqa] [--no-chat]
  aun videos bulk update --ids <أ,ب> [--visibility <الظهور>] [--category <الفئة>] [--add-tags <أ,ب>] [--remove-tags <أ,ب>]
  aun videos bulk undo --operation <المعرّف> --ids <أ,ب> | schedule --ids <أ,ب> --start-at <وقت ISO> [--interval <دقائق>]
  aun videos bulk delete --ids <أ,ب> | restore --ids <أ,ب>
  aun videos delete <معرّف-المرئي>          إلى سلة المهملات، ويمكن استعادته خلال ٣٠ يومًا
  aun videos restore <معرّف-المرئي>
  aun videos reprocess <معرّف-المرئي> | --all-failed
  aun videos review appeal <معرّف-المرئي> --message <السبب> | resubmit <معرّف-المرئي>

التعاون
  aun videos collaborators list <معرّف-المرئي> [--kind video|stream]
  aun videos collaborators invite <معرّف-المرئي> <معرّف-القناة|@الاسم…> [--share-analytics]
  aun videos collaborators remove <معرّف-المرئي> <معرّف-القناة|@الاسم> | order <معرّف-المرئي> <معرّف-القناة|@الاسم…>
  aun videos collaborators analytics <معرّف-المرئي> <معرّف-القناة|@الاسم> --on|--off
  aun collaborations invitations | joined [--cursor <المؤشر>] | get|preview <معرّف-التعاون>
  aun collaborations accept|withdraw <معرّف-التعاون> | decline <معرّف-التعاون> [--refuse-channel]
  aun collaborations analytics <معرّف-التعاون> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
  aun collaborations settings [--who-can-invite anyone|subscribed|nobody] [--show-in-tabs yes|no] [--refuse <أ,ب>] [--allow <أ,ب>]

الترجمات
  aun captions list <معرّف-المرئي>
  aun captions download <معرّف-المرئي> --language <اللغة> | --caption-version <معرّف-النسخة> [--format vtt|srt] [--draft] [--out <الملف>]
  aun captions upload <معرّف-المرئي> <ملف .srt أو .vtt أو .sbv> --language <اللغة> [--label <نص>] [--default]
  aun captions default|remove <معرّف-المرئي> --language <اللغة>
  aun captions version get|publish|unpublish|delete <معرّف-المرئي> <معرّف-النسخة>
  aun captions draft get|publish|discard <معرّف-المرئي> --language <اللغة>
  aun captions transcribe <معرّف-المرئي> --language <اللغة>
  aun captions translate <معرّف-المرئي> --from <اللغة> --to <لغة,لغة> [--caption-version <معرّف-النسخة>] | cancel <معرّف-المرئي> <معرّف-المهمة>
  aun captions titles status|suggest|dismiss <معرّف-المرئي> | apply <معرّف-المرئي> --title-ar <نص> --title-en <نص> [--expected <نص>]
  aun channels quran get | catalog [--language <اللغة>] | set --language <اللغة> --translation <المعرّف> | reset --language <اللغة>
  aun channels quran viewer-titles on|off

قوائم التشغيل والبث المباشر والتعليقات
  aun playlists list [--search <نص>] | get <المعرّف> | create --title <نص> [--visibility <الظهور>] | update <المعرّف> [--title <نص>] | delete <المعرّف>
  aun playlists add|remove|reorder <المعرّف> --ids <أ,ب> | job <المعرّف> <معرّف-المهمة> [--retry]
  aun live list [--status <الحالة>] | get <المعرّف> | create --title <نص> [--at <وقت ISO>] [--event <النوع>] [--private] | update <المعرّف> […]
  aun live ingest <المعرّف> [--reveal-key] | start <المعرّف> | end <المعرّف> | delete <المعرّف>
  aun live chat list|held <المعرّف> | post <المعرّف> --text <نص> | remove|restore|pin|unpin|block <المعرّف> <معرّف-الرسالة>
  aun live chat settings <المعرّف> [--on|--off] [--slow-mode 0|5|10|30|60] [--hold none|basic|strict]
  aun comments inbox [--tab inbox|held|removed] | list <معرّف-المرئي> | reply <معرّف-المرئي> [<معرّف-التعليق>] --text <نص>
  aun comments approve|hold|restore|pin|unpin|heart|unheart|delete <معرّف-المرئي> <معرّف-التعليق> | edit <معرّف-المرئي> <معرّف-التعليق> --text <نص>
  aun comments approve <معرّف-المرئي> <معرّف-التعليق> --text-version <textVersion>   (النص الذي قرأته فقط؛ انظر inbox --tab held --json)
  aun comments bulk --action <الإجراء> --items video:<معرّف-المرئي>:<معرّف-التعليق>[:<textVersion>],… | blocks | block|unblock <معرّف-المستخدم>

المنشورات والبطاقات والإحصاءات والاستيراد ومواقع التواصل والمواقع
  aun posts list [--type <النوع>] [--status <الحالة>] | get <معرّف-المنشور> | delete <معرّف-المنشور>
  aun posts create --text <نص> [--images a.jpg,b.png | --gif f.gif | --video <المعرّف> | --link <الرابط> | --question <السؤال> --options أ,ب]
                   [--title <نص>] [--locale en|ar] [--visibility public|subscribers] [--at <وقت ISO>]
  aun posts update <معرّف-المنشور> [--text <نص>] [--title <نص>] [--visibility <الظهور>] [--pinned on|off]
  aun cards available | preview|publish --quran 2:255 | --qaf <معرّف-النص> | --message <نص> [--template <القالب>] [--format square|portrait] | status <معرّف-المهمة>
  aun analytics summary|metrics|channel|top | video|retention <معرّف-المرئي>  [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--format json|csv|table]
  aun import youtube available|status|connect [--captions] | get|start|cancel <معرّف-الاستيراد> | select <معرّف-الاستيراد> --items <أ,ب>
  aun import youtube retry <معرّف-الاستيراد> <معرّف-العنصر> | link-back <معرّف-الاستيراد> [--out <file.csv>]
  aun social overview | connect x|telegram|bluesky|mastodon [--handle <الاسم>] [--instance <الخادم>] | disconnect <معرّف-الحساب>
  aun social deliveries | retry <معرّف-الإرسال> | share-kit <معرّف-المرئي> | account <معرّف-الحساب> --language en|ar
  aun social webhooks list | add --url <الرابط> --events <أ,ب> [--reveal-secret] | update <المعرّف> [--on|--off] | delete|test|deliveries <المعرّف>
  aun social webhooks rotate <المعرّف> [--reveal-secret]
  aun sites get | update --file <settings.json> --etag <القيمة> | preview [--file <settings.json>] | pages
  aun sites page get <المعرّف> | create --file <page.json> | update <المعرّف> --file <page.json> --etag <القيمة> | restore <المعرّف> --revision <رقم> | delete <المعرّف>

الملاحظات
  aun notes list [--video <المعرّف>] | add <معرّف-المرئي> --at <الوقت> --text <نص> | update <معرّف-الملاحظة> --at <الوقت> --text <نص>
  aun notes delete <معرّف-الملاحظة> | delete-all [--video <المعرّف>] | export [--video <المعرّف>] [--out <file.md>]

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

/** A message with {placeholders} and plural selects filled. Values are inserted as given (callers format numbers). */
export function t(lang: Lang, key: CopyKey, vars: Record<string, string | number> = {}): string {
	const shown = Object.fromEntries(Object.entries(vars).map(([name, v]) => [name, typeof v === 'number' ? fmtNumber(v, lang) : v]));
	return fillTemplate(lang, COPY[lang][key], shown);
}

export function langFrom(flag: string | undefined, env: Readonly<Record<string, string | undefined>>): Lang {
	const pick = (flag || env.AUN_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
	return pick.startsWith('ar') ? 'ar' : 'en';
}
