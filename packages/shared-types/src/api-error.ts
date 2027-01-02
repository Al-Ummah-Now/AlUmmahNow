/**
 * One error envelope for every API we own (wiki AUN-FEATURES §5.2, decision O40; owner 2026-11-22:
 * errors from the server must show properly "even when a client doesn't support them yet").
 *
 *   { success: false, code, message, lang, action, retryAfter?, helpUrl?, reference?, feature?,
 *     error (old clients), errors (chanfana field list, 400s) }
 *
 * - `code` is stable snake_case; clients branch on it, never on the text.
 * - `message` is a whole sentence for a person, in `lang`, from the catalogue below, never from an
 *   exception, a binding or a provider: no internals reach users.
 * - A client that doesn't know `code` shows `message` as sent, with the button for `action`.
 * - The status code never changes; `feature_off` stays 404.
 *
 * `buildErrorEnvelope` is pure: each worker's response middleware calls it for every
 * `success: false` JSON answer, so endpoints written before the envelope get it too.
 */
import { featureOffMessage, isFeatureKey, type FeatureKey } from './feature-registry';
import { formatNumber } from './locale-format.ts';
import { formatCountNoun } from './count-nouns.ts';
import { CHANNEL_LINK_TITLE_MAX, NAME_MAX, PLAYLIST_DESCRIPTION_MAX } from './text-limits.ts';
import { VIDEO_TITLE_MAX } from './video-title.ts';

export type ApiErrorLang = 'en' | 'ar';
export const API_ERROR_ACTIONS = ['retry', 'sign_in', 'update_app', 'contact_support', 'none'] as const;
export type ApiErrorAction = (typeof API_ERROR_ACTIONS)[number];

export interface ApiErrorBody {
  success: false;
  code: string;
  message: string;
  lang: ApiErrorLang;
  action: ApiErrorAction;
  retryAfter?: number;
  helpUrl?: string;
  reference?: string;
  feature?: FeatureKey;
  /** Kept for clients written before the envelope (its old value) */
  error?: unknown;
  /** chanfana's field list on validation errors */
  errors?: unknown;
  [extra: string]: unknown;
}

/** What an endpoint may add to an error besides its code; the envelope fills in the rest. */
export interface ApiErrorExtra {
  feature?: FeatureKey;
  retryAfter?: number;
  helpUrl?: string;
  /** The old `error` value, for clients written before the envelope that read it */
  error?: string;
  [extra: string]: unknown;
}

/**
 * The body an endpoint answers with on an error (wiki AUN-FEATURES §5.2): `success: false`, a
 * catalogue code and anything extra. The error envelope middleware adds `message`, `lang` and
 * `action`. Workers answer through their `apiError(c, status, code, extra)` helper, never a
 * hand-written `{ success: false, ... }` (scripts/ci/check-error-bodies.ts).
 */
export function apiErrorBody(code: string, extra: ApiErrorExtra = {}): { success: false; code: string } & ApiErrorExtra {
  return { ...extra, success: false, code };
}

interface CatalogueEntry {
  action: ApiErrorAction;
  en: string;
  ar: string;
  /** A more exact message when the body names its `problem` (e.g. upload_too_large: file_too_large) */
  byProblem?: Readonly<Record<string, { en: string; ar: string }>>;
}

/** Messages by code. Codes may be added, never renamed. */
export const API_ERROR_CATALOGUE: Readonly<Record<string, CatalogueEntry>> = Object.freeze({
  // 400 family
  bad_request: { action: 'none', en: 'Something in this request isn’t right. Check it and try again.', ar: 'في هذا الطلب ما لا يصح. راجعه وحاول مرة أخرى.' },
  invalid_request: { action: 'none', en: 'Some details aren’t right. Check them and try again.', ar: 'بعض التفاصيل غير صحيحة. راجعها وحاول مرة أخرى.' },
  validation_error: { action: 'none', en: 'Some details aren’t right. Check them and try again.', ar: 'بعض التفاصيل غير صحيحة. راجعها وحاول مرة أخرى.' },
  // Videos admin settings (#1427, #1433)
  invalid_recipients: { action: 'none', en: 'Some recipient addresses aren’t right, or a list has too many or too few. Check them and try again.', ar: 'بعض عناوين المستلمين غير صحيحة، أو في إحدى القوائم عدد أكثر أو أقل من المسموح. راجعها وحاول مرة أخرى.' },
  x_cap_over_budget: { action: 'none', en: 'The X spending cap can’t be more than the monthly budget.', ar: 'لا يمكن أن يتجاوز حدّ الإنفاق على منصة إكس الميزانيةَ الشهرية.' },
  invalid_x_cap: { action: 'none', en: 'The X spending cap must be a number within its allowed range.', ar: 'يجب أن يكون حدّ الإنفاق على منصة إكس رقمًا ضمن المدى المسموح.' },
  not_official_handle: { action: 'none', en: 'Only a handle on the official list can be taken back.', ar: 'لا يُستعاد إلا معرّف من القائمة الرسمية.' },
  official_handle_take_back: { action: 'none', en: 'Official handles are given with Take back handle.', ar: 'تُمنح المعرّفات الرسمية عبر «استعادة المعرّف».' },
  // Channel move offers (wiki AUN-CHANNEL-CLAIM §5). move_* where another route has its own use of the plain code
  move_not_owner: { action: 'none', en: 'Only the channel owner can move it.', ar: 'لا ينقل القناة إلا مالكها.' },
  move_already_owner: { action: 'none', en: 'That account already owns this channel.', ar: 'هذا الحساب يملك القناة بالفعل.' },
  reauth_required: { action: 'sign_in', en: 'Sign in again to continue.', ar: 'سجّل الدخول مرة أخرى للمتابعة.' },
  move_confirm_mismatch: { action: 'none', en: 'Type the channel’s @handle to confirm.', ar: 'اكتب معرّف القناة لتأكيد النقل.' },
  receiver_not_channel_admin: { action: 'none', en: 'A channel can only go to one of its admins.', ar: 'لا تُنقل القناة إلا إلى أحد مشرفيها.' },
  official_handle: { action: 'none', en: 'A channel with an official handle is moved by the team.', ar: 'القناة ذات المعرّف الرسمي ينقلها الفريق.' },
  move_in_progress: { action: 'none', en: 'This channel is already being moved. Try again once that finishes.', ar: 'يجري نقل هذه القناة بالفعل. حاول مرة أخرى بعد انتهائه.' },
  move_channel_live: { action: 'none', en: 'This channel is live now. Try again after the broadcast ends.', ar: 'هذه القناة تبث مباشرةً الآن. حاول مرة أخرى بعد انتهاء البث.' },
  move_channel_has_support: { action: 'none', en: 'A channel that receives creator support can’t be moved this way.', ar: 'لا يمكن نقل قناة تتلقى دعمًا لصانع المحتوى بهذه الطريقة.' },
  move_channel_suspended: { action: 'none', en: 'This channel is suspended, so it can’t be moved.', ar: 'هذه القناة موقوفة، فلا يمكن نقلها.' },
  channel_under_review: { action: 'none', en: 'A report about this channel is under review, so it can’t be moved now.', ar: 'بلاغ عن هذه القناة قيد المراجعة، فلا يمكن نقلها الآن.' },
  move_check_unavailable: { action: 'retry', en: 'We couldn’t check this channel just now, so it wasn’t moved. Please try again shortly.', ar: 'تعذّر فحص هذه القناة الآن، فلم تُنقل. يُرجى المحاولة بعد قليل.' },
  move_receiver_not_allowed: { action: 'none', en: 'That account can’t receive a channel.', ar: 'لا يمكن لهذا الحساب استلام قناة.' },
  move_receiver_channel_limit: { action: 'none', en: 'That account already has as many channels as it can.', ar: 'لدى هذا الحساب أقصى عدد من القنوات المسموح له.' },
  moved_recently: { action: 'none', en: 'This channel was moved less than 30 days ago.', ar: 'نُقلت هذه القناة قبل أقل من ٣٠ يومًا.' },
  offer_open: { action: 'none', en: 'This channel already has an open offer.', ar: 'لهذه القناة عرض مفتوح بالفعل.' },
  offer_not_found: { action: 'none', en: 'This offer is no longer open.', ar: 'لم يعد هذا العرض مفتوحًا.' },
  own_channel: { action: 'none', en: 'This video is already on that channel.', ar: 'هذا المرئي على تلك القناة أصلًا.' },
  duplicate_channel: { action: 'none', en: 'A channel can be added once.', ar: 'تُضاف القناة مرة واحدة.' },
  collaborator_limit: { action: 'none', en: 'This video has as many collaborators as it can, counting waiting invitations. Remove one, then try again.', ar: 'بلغ هذا المرئي أقصى عدد من المتعاونين، ومنهم من لم يُجب بعد. أزل واحدًا ثم حاول مرة أخرى.' },
  changed_elsewhere: { action: 'none', en: 'The collaborators changed while you were editing. Check the list and save again.', ar: 'تغيّر المتعاونون أثناء تعديلك. راجع القائمة ثم احفظ مرة أخرى.' },
  live_not_ended: { action: 'none', en: 'You can invite collaborators once the live stream has ended and its recording is ready.', ar: 'يمكنك دعوة المتعاونين بعد انتهاء البث المباشر وتوفر تسجيله.' },
  accept_after_live: { action: 'none', en: 'This stream is live again. You can accept once it has ended and its recording is ready.', ar: 'عاد هذا البث إلى الهواء. يمكنك القبول بعد انتهائه وتوفر تسجيله.' },
  item_not_ready: { action: 'none', en: 'This can’t be shown yet, so you can’t accept now. Your invitation is still waiting.', ar: 'لا يمكن عرض هذا المحتوى بعد، لذا لا يمكنك القبول الآن. ما زالت دعوتك في الانتظار.' },
  channel_moving: { action: 'retry', en: 'This channel is being moved to a new owner. Please try again later.', ar: 'يجري نقل هذه القناة إلى مالك جديد. يُرجى المحاولة لاحقًا.' },
  invitation_closed: { action: 'none', en: 'This invitation is no longer open.', ar: 'لم تعد هذه الدعوة مفتوحة.' },
  cannot_invite: { action: 'none', en: 'This channel can’t be invited.', ar: 'لا يمكن دعوة هذه القناة.' },
  owner_changed: { action: 'none', en: 'The channel’s owner changed since the offer was made.', ar: 'تغيّر مالك القناة منذ تقديم العرض.' },
  transfer_reason_required: { action: 'none', en: 'Give a reason of 10 to 500 characters.', ar: 'اكتب سببًا من ١٠ إلى ٥٠٠ حرف.' },
  unauthorized: { action: 'sign_in', en: 'Please sign in again.', ar: 'يُرجى تسجيل الدخول مرة أخرى.' },
  authentication_required: { action: 'sign_in', en: 'Please sign in to continue.', ar: 'يُرجى تسجيل الدخول للمتابعة.' },
  token_expired: { action: 'sign_in', en: 'Your session has ended. Please sign in again.', ar: 'انتهت جلستك. يُرجى تسجيل الدخول مرة أخرى.' },
  forbidden: { action: 'none', en: 'You don’t have permission to do this.', ar: 'ليست لديك صلاحية للقيام بهذا.' },
  not_flagged: { action: 'none', en: 'No check has flagged a problem with this index.', ar: 'لم تكشف الفحوص عن مشكلة في هذا الفهرس.' },
  not_found: { action: 'none', en: 'We couldn’t find what you were looking for.', ar: 'لم نعثر على ما تبحث عنه.' },
  video_not_found: { action: 'none', en: 'This video isn’t available.', ar: 'هذا المرئي غير متاح.' },
  // Captions & translation settings (admin) and the per-video language rules they set
  language_cap: { action: 'none', en: 'This video already has the most translated languages allowed.', ar: 'بلغ هذا المرئي أقصى عدد مسموح به من لغات الترجمة.' },
  // Caption versions (caption-versions.ts)
  version_not_found: { action: 'none', en: 'This version is no longer here. Refresh the page.', ar: 'لم تعد هذه النسخة موجودة. حدّث الصفحة.' },
  version_published: { action: 'none', en: 'Viewers see this version. Unpublish it or publish another one, then delete it.', ar: 'هذه النسخة معروضة للمشاهدين. ألغِ نشرها أو انشر غيرها ثم احذفها.' },
  version_in_progress: { action: 'none', en: 'This version is still being made. Cancel it instead.', ar: 'ما زال إعداد هذه النسخة جاريًا. يمكنك إلغاؤه.' },
  version_not_ready: { action: 'none', en: 'This version has no text yet.', ar: 'لا نص في هذه النسخة بعد.' },
  draft_not_found: { action: 'none', en: 'These captions are no longer here. Refresh the page.', ar: 'لم تعد هذه الترجمة النصية موجودة. حدّث الصفحة.' },
  draft_conflict: { action: 'none', en: 'These captions changed since you opened them. Open them again.', ar: 'تغيّرت هذه الترجمة النصية بعد أن فتحتها. افتحها من جديد.' },
  draft_empty: { action: 'none', en: 'No line has text yet.', ar: 'لا نص في أي سطر بعد.' },
  source_language_mismatch: { action: 'none', en: 'That version is in another language. Choose the version again.', ar: 'تلك النسخة بلغة أخرى. اختر النسخة من جديد.' },
  queue_unavailable: { action: 'retry', en: 'This couldn’t be started. Try again in a moment.', ar: 'تعذّر البدء. حاول مرة أخرى بعد قليل.' },
  transcript_not_found: { action: 'none', en: 'There is no transcript to use for this video.', ar: 'لا يوجد نص مفرّغ لهذا المرئي.' },
  language_not_offered: { action: 'none', en: 'Captions aren’t translated into this language.', ar: 'لا تُترجم النصوص إلى هذه اللغة.' },
  invalid_setting: { action: 'none', en: 'A setting isn’t valid. Check the highlighted field.', ar: 'أحد الإعدادات غير صحيح. راجع الحقل المُعلَّم.' },
  job_not_active: { action: 'none', en: 'This caption job has already finished or stopped.', ar: 'انتهت مهمة الترجمة النصية هذه أو توقفت.' },
  import_reupload: { action: 'none', en: 'The team imported this video and will upload its file again.', ar: 'استورد الفريق هذا المرئي، وسيعيد رفع ملفه.' },
  channel_not_found: { action: 'none', en: 'This channel isn’t available.', ar: 'هذه القناة غير متاحة.' },
  playlist_not_found: { action: 'none', en: 'This playlist isn’t available.', ar: 'قائمة التشغيل هذه غير متاحة.' },
  method_not_allowed: { action: 'none', en: 'This action isn’t possible here.', ar: 'لا يمكن القيام بهذا الإجراء هنا.' },
  conflict: { action: 'retry', en: 'This changed while you were working on it. Reload and try again.', ar: 'تغيّر هذا أثناء عملك عليه. أعد التحميل وحاول مرة أخرى.' },
  // Review queue (docs/specs/VIDEO-REVIEW.md §6)
  claimed: { action: 'none', en: 'Another reviewer is working on this one. Pick another, or come back in a few minutes.', ar: 'يعمل مراجع آخر على هذا العنصر. اختر غيره أو عد إليه بعد دقائق.' },
  already_decided: { action: 'none', en: 'This review changed since you opened it. Open it again to see where it stands.', ar: 'تغيّرت هذه المراجعة منذ أن فتحتها. افتحها مرة أخرى لترى ما وصلت إليه.' },
  edited_since: { action: 'none', en: 'This post was edited after you opened it. The new version is being checked.', ar: 'عُدّل هذا المنشور بعد أن فتحته، ويجري الآن فحص النسخة الجديدة.', byProblem: { nothing_waits: { en: 'This post has changed since this review began. There is nothing left to decide here.', ar: 'تغيّر هذا المنشور منذ بدء هذه المراجعة، ولم يبقَ هنا ما يحتاج إلى قرار.' } } },
  different_reviewer: { action: 'none', en: 'Someone else has to decide this appeal.', ar: 'يجب أن يبتّ في هذا الاعتراض شخص آخر.' },
  staff_only: { action: 'none', en: 'This is for the platform’s staff only.', ar: 'هذا متاح لفريق المنصة فقط.' },
  feature_precondition: { action: 'none', en: 'This can’t be turned on yet.', ar: 'لا يمكن تشغيل هذا بعد.' },
  feature_changed: { action: 'none', en: 'Someone else changed this a moment ago.', ar: 'غيّر شخص آخر هذا قبل لحظات.' },
  payload_too_large: { action: 'none', en: 'This is too large to send.', ar: 'هذا أكبر من أن يُرسل.' },
  invalid_excerpt: { action: 'none', en: 'The caption excerpt is too long or could not be read.', ar: 'مقتطف الترجمات النصية طويل جدًا أو تعذّرت قراءته.' },
  invalid_title: { action: 'none', en: 'Check the Arabic and English titles before accepting.', ar: 'راجع العنوانين بالعربية والإنجليزية قبل القبول.' },
  title_suggestion_dismissed: { action: 'none', en: 'This title suggestion was dismissed.', ar: 'تم تجاهل اقتراح العنوان.' },
  captions_unavailable: { action: 'none', en: 'This video has no captions yet.', ar: 'لا توجد ترجمة نصية لهذا المرئي بعد.' },
  captions_no_speech: { action: 'none', en: 'The captions don’t contain enough speech to suggest a title. Edit the captions or enter a title.', ar: 'لا تتضمن الترجمات النصية كلامًا كافيًا لاقتراح عنوان. عدّل الترجمات النصية أو أدخل عنوانًا.' },
  title_suggestion_unusable: { action: 'none', en: 'The service couldn’t generate a usable title from these captions. Enter a title manually.', ar: 'تعذّر توليد عنوان مناسب من هذه الترجمات النصية. أدخل عنوانًا يدويًا.' },
  // With a number in them: built when read, since making a number format takes milliseconds of every API start
  title_too_long: { action: 'none', get en() { return `This title is too long. A title can have up to ${formatCountNoun('en', VIDEO_TITLE_MAX, 'character')} in each language.`; }, get ar() { return `هذا العنوان طويل جدًا. الحد الأقصى للعنوان في كل لغة ${formatCountNoun('ar', VIDEO_TITLE_MAX, 'character')}.`; } },
  description_too_long: { action: 'none', get en() { return `This description is too long. A description can have up to ${formatCountNoun('en', PLAYLIST_DESCRIPTION_MAX, 'character')} in each language.`; }, get ar() { return `هذا الوصف طويل جدًا. الحد الأقصى للوصف في كل لغة ${formatCountNoun('ar', PLAYLIST_DESCRIPTION_MAX, 'character')}.`; } },
  name_too_long: { action: 'none', get en() { return `This name is too long. A name can have up to ${formatCountNoun('en', NAME_MAX, 'character')} in each language.`; }, get ar() { return `هذا الاسم طويل جدًا. الحد الأقصى للاسم في كل لغة ${formatCountNoun('ar', NAME_MAX, 'character')}.`; } },
  too_many_languages: { action: 'none', en: 'This text has too many languages. Remove some of them.', ar: 'لغات هذا النص أكثر من المسموح. احذف بعضها.' },
  link_title_too_long: { action: 'none', get en() { return `This link title is too long. A link title can have up to ${formatCountNoun('en', CHANNEL_LINK_TITLE_MAX, 'character')}.`; }, get ar() { return `عنوان الرابط طويل جدًا. الحد الأقصى لعنوان الرابط ${formatCountNoun('ar', CHANNEL_LINK_TITLE_MAX, 'character')}.`; } },
  kids_changed_since: { action: 'retry', en: 'This video was edited after you opened it. Reload to see what it says now.', ar: 'عُدِّل هذا المرئي بعد أن فتحته. أعد التحميل لترى ما فيه الآن.' },
  kids_kids_category: { action: 'none', en: 'Its category is for kids, so taking the mark off changes nothing. Move it to another category instead.', ar: 'تصنيفه للأطفال، فإزالة العلامة لا تغيّر شيئًا. انقله إلى تصنيف آخر.' },
  kids_not_marked: { action: 'none', en: 'This video is not marked as made for kids.', ar: 'هذا المرئي غير معلَّم بأنه مخصص للأطفال.' },
  kids_still_kids: { action: 'none', en: 'That category is for kids too. Pick one that is not.', ar: 'ذلك التصنيف للأطفال أيضًا. اختر تصنيفًا ليس للأطفال.' },
  kids_age_restricted: { action: 'none', en: 'This video is age-restricted, so it cannot be suitable for kids. Take the age restriction off first.', ar: 'هذا المرئي مقيّد بالعمر، فلا يمكن أن يكون مناسبًا للأطفال. أزل التقييد العمري أولًا.' },
  kids_check_not_open: { action: 'none', en: 'Another look has already been asked for, or the video is no longer kept out of the kids category.', ar: 'سبق طلب مراجعة أخرى، أو لم يعد المرئي محجوبًا عن تصنيف الأطفال.' },
  title_changed: { action: 'retry', en: 'The title changed while you were reviewing it. Reload to see the current title.', ar: 'تغيّر العنوان أثناء مراجعته. أعد التحميل لرؤية العنوان الحالي.' },
  suggestion_failed: { action: 'retry', en: 'Could not suggest a title. Try again.', ar: 'تعذّر اقتراح عنوان. أعد المحاولة.' },
  rate_limited: { action: 'retry', en: 'That was a lot of requests in a short time. Please wait a moment and try again.', ar: 'كانت هذه طلبات كثيرة في وقت قصير. يُرجى الانتظار قليلًا ثم المحاولة مرة أخرى.' },
  download_rate_limited: { action: 'retry', en: 'You’ve reached the download rate limit. Please wait a while and try again.', ar: 'وصلت إلى الحد المسموح به لطلبات التنزيل. يُرجى الانتظار قليلًا ثم المحاولة مرة أخرى.' },
  download_not_allowed: { action: 'none', en: 'This video can’t be downloaded.', ar: 'لا يمكن تنزيل هذا المرئي.' },
  download_disabled_by_creator: { action: 'none', en: 'The creator disabled downloads for this video.', ar: 'عطّل صاحب القناة التنزيل لهذا المرئي.' },
  rendition_not_ready: { action: 'retry', en: 'This video isn’t ready to download yet. Please try again later.', ar: 'هذا المرئي غير جاهز للتنزيل بعد. يُرجى المحاولة لاحقًا.' },
  human_check_failed: { action: 'retry', en: 'We couldn’t confirm you’re a person. Please try again.', ar: 'لم نتمكن من التأكد من أنك شخص. يُرجى المحاولة مرة أخرى.' },
  unsupported_api_version: { action: 'update_app', en: 'This version of the app is no longer supported. Please update it.', ar: 'لم يعد هذا الإصدار من التطبيق مدعومًا. يُرجى تحديثه.' },
  app_update_required: { action: 'update_app', en: 'Please update the app to continue.', ar: 'يُرجى تحديث التطبيق للمتابعة.' },
  // Feature switches (the message comes from the registry entry; this is the fallback)
  feature_off: { action: 'none', en: 'This feature isn’t available right now.', ar: 'هذه الميزة غير متاحة الآن.' },
  // Creator Terms gate (Play UGC policy)
  terms_required: { action: 'none', en: 'Please review and accept the Terms of Service and Community Guidelines before continuing.', ar: 'يُرجى مراجعة شروط الاستخدام وإرشادات المجتمع والموافقة عليها قبل المتابعة.' },
  terms_version_changed: { action: 'retry', en: 'The Terms of Service were updated. Please review and accept the latest version.', ar: 'تم تحديث شروط الاستخدام. يُرجى مراجعة أحدث إصدار والموافقة عليه.' },
  // Live chat (wiki E17)
  live_chat_empty: { action: 'none', en: 'Write a message first.', ar: 'اكتب رسالة أولًا.' },
  live_chat_too_long: { action: 'none', en: 'This message is too long.', ar: 'هذه الرسالة طويلة جدًا.' },
  live_chat_link: { action: 'none', en: 'Links can’t be sent in this chat.', ar: 'لا يمكن إرسال الروابط في هذه المحادثة.' },
  live_chat_blocked_word: { action: 'none', en: 'This message can’t be sent. Please change the wording.', ar: 'لا يمكن إرسال هذه الرسالة. يُرجى تغيير الصياغة.' },
  live_chat_subscribers_only: { action: 'none', en: 'Only the channel’s subscribers can write here.', ar: 'الكتابة هنا للمشتركين في القناة فقط.' },
  live_chat_slow_mode: { action: 'retry', en: 'Please wait a moment before your next message.', ar: 'يُرجى الانتظار قليلًا قبل رسالتك التالية.' },
  live_chat_duplicate: { action: 'none', en: 'You just sent this message.', ar: 'أرسلت هذه الرسالة قبل قليل.' },
  live_chat_cannot_block: { action: 'none', en: 'This person can’t be blocked here.', ar: 'لا يمكن حظر هذا الشخص هنا.' },
  // Premieres (wiki E17)
  premiere_bad_time: { action: 'none', en: 'Choose a time from 5 minutes to a year ahead.', ar: 'اختر وقتًا بعد ٥ دقائق على الأقل وخلال سنة.' },
  premiere_video_unsuitable: { action: 'none', en: 'This video can’t be shown as a premiere.', ar: 'لا يمكن عرض هذا المرئي عرضًا أول.' },
  premiere_video_not_ready: { action: 'none', en: 'This video isn’t ready yet.', ar: 'هذا المرئي ليس جاهزًا بعد.' },
  premiere_video_already_open: { action: 'none', en: 'People can already watch this video, so it can’t be a premiere.', ar: 'هذا المرئي متاح للمشاهدة بالفعل، فلا يمكن عرضه عرضًا أول.' },
  premiere_video_scheduled: { action: 'none', en: 'This video has a publish date. Cancel it first.', ar: 'لهذا المرئي موعد نشر. ألغه أولًا.' },
  premiere_exists: { action: 'none', en: 'This video already has a premiere.', ar: 'لهذا المرئي عرض أول بالفعل.' },
  premiere_scheduled: { action: 'none', en: 'This video is waiting for its premiere. Cancel the premiere first.', ar: 'ينتظر هذا المرئي عرضه الأول. ألغِ العرض الأول أولًا.' },
  premiere_started: { action: 'none', en: 'This premiere has already started.', ar: 'بدأ هذا العرض الأول بالفعل.' },
  live_stream_removed: { action: 'none', en: 'A moderator removed this live stream.', ar: 'أزال أحد المشرفين هذا البث.' },
  premiere_not_startable: { action: 'retry', en: 'This premiere can’t start right now.', ar: 'لا يمكن بدء هذا العرض الأول الآن.' },
  premiere_no_ingest: { action: 'none', en: 'A premiere plays an uploaded video, so there’s nothing to stream.', ar: 'يعرض العرض الأول مرئيًا مرفوعًا، فلا يوجد ما يُبث.' },
  premiere_fixed: { action: 'none', en: 'This can’t be changed on a premiere.', ar: 'لا يمكن تغيير هذا في عرض أول.' },
  // A live stream's or premiere's own thumbnail (#1891)
  invalid_thumbnail: { action: 'none', en: 'Use a JPEG, PNG or WebP image of up to 2 MB, at least 320 by 180 pixels.', ar: 'استخدم صورة بصيغة جيه بي إي جي أو بي إن جي أو ويب بي لا يتجاوز حجمها ٢ ميغابايت، ولا تقل أبعادها عن ٣٢٠ في ١٨٠ بكسل.' },
  thumbnail_shape: { action: 'none', en: 'The thumbnail must be 16:9. Crop it first.', ar: 'يجب أن تكون نسبة الصورة المصغّرة ١٦:٩. اقتصّها أولًا.' },
  // Creator support (wiki AUN-MEMBERS): Studio › Support payout setup
  support_invalid_country: { action: 'none', en: 'Choose the country your bank account or wallet is in.', ar: 'اختر الدولة التي يوجد فيها حسابك المصرفي أو محفظتك.' },
  support_decision_open: { action: 'none', en: 'Payouts can’t be set up yet.', ar: 'لا يمكن إعداد استلام الدفعات بعد.' },
  support_country_blocked: { action: 'none', en: 'Payouts aren’t available in this country.', ar: 'استلام الدفعات غير متاح في هذه الدولة.' },
  support_country_waitlist: { action: 'none', en: 'Payouts aren’t available in this country yet. We’ll let you know when they are.', ar: 'استلام الدفعات غير متاح في هذه الدولة بعد. سنخبرك عندما يتاح.' },
  support_country_external_link_only: { action: 'none', en: 'Payouts through {brand} aren’t available in this country.', ar: 'استلام الدفعات عبر {brand} غير متاح في هذه الدولة.' },
  support_no_rail_for_country: { action: 'none', en: 'No payout service we use reaches this country yet.', ar: 'لا تصل أيٌّ من خدمات الدفع التي نستخدمها إلى هذه الدولة بعد.' },
  support_rail_unavailable: { action: 'retry', en: 'The payout service didn’t answer. Please try again in a moment.', ar: 'لم تستجب خدمة الدفع. يُرجى المحاولة بعد قليل.' },
  support_no_payee: { action: 'none', en: 'Set up payouts first.', ar: 'أعدّ استلام الدفعات أولًا.' },
  // Creator support: the support sheet and Settings › Support (wiki AUN-MEMBERS §11)
  support_amount_too_small: { action: 'none', en: 'Choose a larger amount.', ar: 'اختر مبلغًا أكبر.' },
  support_currency_unavailable: { action: 'none', en: 'Support isn’t available in this currency.', ar: 'الدعم غير متاح بهذه العملة.' },
  support_age_required: { action: 'none', en: 'Confirm you’re old enough to send support.', ar: 'أكّد أنك بلغت السن التي تسمح لك بإرسال الدعم.' },
  support_consent_required: { action: 'none', en: 'Tick the box to agree to the monthly charge.', ar: 'حدّد المربع للموافقة على الاقتطاع الشهري.' },
  support_message_too_long: { action: 'none', en: 'Your message is too long.', ar: 'رسالتك طويلة جدًا.' },
  support_pledge_ended: { action: 'retry', en: 'We couldn’t stop this monthly support right now. Please try again in a moment.', ar: 'تعذّر إيقاف هذا الدعم الشهري الآن. يُرجى المحاولة بعد قليل.' },
  // Creator support admin (wiki AUN-MEMBERS §9.6): finance list, payouts, settings
  support_not_finance: { action: 'none', en: 'Only people on the organization’s finance list can do this.', ar: 'لا يقوم بهذا إلا من هم في قائمة المالية في المؤسسة.' },
  support_tech_staff: { action: 'none', en: 'Tech staff can’t be on the finance list or hold money permissions.', ar: 'لا يمكن أن يكون فريق التقنية في قائمة المالية أو أن يملك صلاحيات الأموال.' },
  // Approval workflows (wiki AUN-WORKFLOWS §8; same text as WORKFLOW_ERROR_MESSAGES)
  change_pending: { action: 'none', en: 'A change to this is already waiting for approval.', ar: 'هناك تغيير على هذا ينتظر الموافقة بالفعل.' },
  approval_not_allowed: { action: 'none', en: 'You can’t approve or reject this request.', ar: 'لا يمكنك الموافقة على هذا الطلب أو رفضه.' },
  propose_not_allowed: { action: 'none', en: 'You can’t propose this change.', ar: 'لا يمكنك اقتراح هذا التغيير.' },
  request_closed: { action: 'none', en: 'This request is already closed.', ar: 'هذا الطلب مُغلق بالفعل.' },
  request_stale: { action: 'none', en: 'This changed since the request was made. Propose it again with the current values.', ar: 'تغيّر هذا منذ تقديم الطلب. اقترحه مرة أخرى بالقيم الحالية.' },
  limit_too_high: { action: 'none', en: 'A limit cannot be raised that far. Choose a lower one.', ar: 'لا يمكن رفع الحد إلى هذه القيمة. اختر حدًا أقل.' },
  version_conflict: { action: 'retry', en: 'Someone else acted on this request a moment ago. It has been refreshed.', ar: 'تصرّف شخص آخر في هذا الطلب قبل لحظات. جرى تحديثه.' },
  rule_below_floor: { action: 'none', en: 'This rule can’t be set lower than its minimum.', ar: 'لا يمكن ضبط هذه القاعدة أقل من حدّها الأدنى.' },
  rule_invalid: { action: 'none', en: 'Check the rule’s values.', ar: 'راجِع قيم القاعدة.' },
  nobody_can_approve: { action: 'none', en: 'Nobody can approve this yet: it needs someone who had no part in it. Add another admin, or let one admin make it again alone and another approve it.', ar: 'لا أحد يستطيع الموافقة على هذا بعد: يلزم من لم يشارك فيه. أضف مشرفًا آخر، أو ليُعِدّه مشرف واحد من جديد ويوافق عليه غيره.' },
  checks_missing: { action: 'none', en: 'Tick every check before you approve.', ar: 'علِّم كل بنود التحقق قبل الموافقة.' },
  // Women blurred: what the check got wrong (docs/features/blur-women.md §Corrections)
  nothing_to_correct: { action: 'none', en: 'There is nothing to correct here.', ar: 'لا شيء هنا يحتاج إلى تصحيح.' },
  picture_stays_blurred: { action: 'none', en: 'We looked at your picture again, and it stays blurred. You can use another picture at any time.', ar: 'نظرنا في صورتك مرة أخرى، وستبقى مموّهة. يمكنك استخدام صورة أخرى متى شئت.' },
  blur_requests_used_up: { action: 'none', en: 'You can report 5 pictures or videos a day. Try again tomorrow.', ar: 'يمكنك الإبلاغ عن ٥ صور أو مرئيات في اليوم. حاول مرة أخرى غدًا.' },
  // Our own ads (docs/features/ads.md)
  sponsor_has_campaigns: { action: 'none', en: 'This sponsor still has campaigns. Delete them first.', ar: 'لهذا الراعي حملات. احذفها أولًا.' },
  sponsor_deleted: { action: 'none', en: 'Its sponsor is deleted. Restore the sponsor first.', ar: 'الراعي محذوف. استعده أولًا.' },
  stop_first: { action: 'none', en: 'It is showing, or will show. Stop it first.', ar: 'الحملة معروضة أو ستُعرض. أوقفها أولًا.' },
  not_running: { action: 'none', en: 'It is not running, so there is nothing to stop.', ar: 'الحملة غير جارية، فلا شيء لإيقافه.' },
  dates_over: { action: 'none', en: 'Its last day has passed. Choose new dates first.', ar: 'مضى آخر يوم لها. اختر تواريخ جديدة أولًا.' },
  ad_link_refused: { action: 'none', en: 'This link can’t be used in an ad.', ar: 'لا يمكن استخدام هذا الرابط في إعلان.' },
  platform_not_open: { action: 'none', en: 'This platform waits for its app store’s answer.', ar: 'هذه المنصة تنتظر رد متجر التطبيقات.' },
  already_approved: { action: 'none', en: 'This is already approved.', ar: 'سبقت الموافقة على هذا.' },
  invalid_image: { action: 'none', en: 'This file couldn’t be read as a picture. Choose another one.', ar: 'تعذّرت قراءة هذا الملف كصورة. اختر صورة أخرى.' },
  invalid_file_type: { action: 'none', en: 'This type of file can’t be used here. Choose another one.', ar: 'لا يمكن استخدام هذا النوع من الملفات هنا. اختر ملفًا آخر.' },
  image_size: { action: 'none', en: 'This picture’s size isn’t right. Crop it again, or choose another one.', ar: 'حجم هذه الصورة غير مناسب. اقتصّها مرة أخرى أو اختر صورة أخرى.' },
  invalid_target: { action: 'none', en: 'Choose a video or a channel.', ar: 'اختر مرئيًا أو قناة.' },
  target_not_found: { action: 'none', en: 'We couldn’t find this video or channel. Check the link.', ar: 'لم نعثر على هذا المرئي أو هذه القناة. راجع الرابط.' },
  no_file: { action: 'none', en: 'Choose a file first.', ar: 'اختر ملفًا أولًا.' },
  already_excluded: { action: 'none', en: 'This is already on the list.', ar: 'هذا موجود في القائمة بالفعل.' },
  deleted: { action: 'none', en: 'This is deleted. Restore it first.', ar: 'هذا محذوف. استعده أولًا.' },
  support_same_person: { action: 'none', en: 'A second person has to do this.', ar: 'يجب أن يقوم بهذا شخص ثانٍ.' },
  support_not_clean: { action: 'none', en: 'The last reconciliation has a gap or hasn’t run, so payouts are stopped.', ar: 'في آخر مطابقة فرق أو لم تُجرَ بعد، لذا توقفت التحويلات.' },
  support_held: { action: 'none', en: 'All payouts are on hold.', ar: 'جميع التحويلات موقوفة.' },
  support_already_approved: { action: 'none', en: 'You already approved this, or you prepared it.', ar: 'سبق أن اعتمدت هذا، أو أنك من أعدّه.' },
  support_wrong_status: { action: 'retry', en: 'This changed while you were looking at it. Reload and try again.', ar: 'تغيّر هذا أثناء اطلاعك عليه. أعد التحميل وحاول مرة أخرى.' },
  support_exists: { action: 'none', en: 'A payout batch for this period already exists.', ar: 'توجد دفعة تحويلات لهذه الفترة بالفعل.' },
  support_not_built: { action: 'none', en: 'This option isn’t available yet.', ar: 'هذا الخيار غير متاح بعد.' },
  // Channel design (wiki AUN-CHANNEL-DESIGN §9)
  channel_design_forbidden: { action: 'none', en: 'Only the channel’s owner and admins can change its design.', ar: 'لا يغيّر تصميم القناة إلا مالكها ومشرفوها.' },
  channel_design_not_in_tier: { action: 'none', en: 'Channel design isn’t included in this channel’s plan.', ar: 'تصميم القناة غير مشمول في خطة هذه القناة.' },
  channel_design_conflict: { action: 'retry', en: 'The design changed somewhere else. Reload and try again.', ar: 'تغيّر التصميم في مكان آخر. أعد التحميل وحاول مرة أخرى.' },
  invalid_channel_design: { action: 'none', en: 'Something in this design isn’t right. Check it and try again.', ar: 'في هذا التصميم ما لا يصح. راجعه وحاول مرة أخرى.' },
  channel_design_version_not_found: { action: 'none', en: 'This version of the design isn’t available.', ar: 'هذا الإصدار من التصميم غير متاح.' },
  channel_design_image_limit: { action: 'none', en: 'This channel has the most images it can keep. Delete one to add another.', ar: 'لدى هذه القناة أقصى عدد من الصور يمكنها الاحتفاظ به. احذف صورة لتضيف أخرى.' },
  invalid_channel_design_image: { action: 'none', en: 'Use a JPEG, PNG or WebP image of up to 5 MB.', ar: 'استخدم صورة بصيغة جيه بي إي جي أو بي إن جي أو ويب بي لا يتجاوز حجمها خمسة ميغابايت.' },
  channel_design_image_not_found: { action: 'none', en: 'This image isn’t in the channel’s images.', ar: 'هذه الصورة ليست ضمن صور القناة.' },
  invalid_reason: { action: 'none', en: 'Write a reason for this change.', ar: 'اكتب سببًا لهذا التغيير.' },
  // Social import sources (wiki TOOLS-ADMIN TA-9, super admins)
  invalid_address: { action: 'none', en: 'We can’t import from this address. Check it and try again.', ar: 'لا يمكن الاستيراد من هذا العنوان. راجعه وحاول مرة أخرى.' },
  not_connected: { action: 'none', en: 'The channel’s owner hasn’t connected this account.', ar: 'لم يربط صاحب القناة هذا الحساب.' },
  permission_required: { action: 'none', en: 'Record whose written permission you have, with a note.', ar: 'سجّل صاحب الإذن الكتابي الذي لديك، مع ملاحظة.' },
  source_exists: { action: 'none', en: 'This channel already imports from this address.', ar: 'تستورد هذه القناة من هذا العنوان بالفعل.' },
  source_not_found: { action: 'none', en: 'We couldn’t find this source.', ar: 'لم نعثر على هذا المصدر.' },
  job_not_found: { action: 'none', en: 'This job isn’t available.', ar: 'هذه المهمة غير متاحة.' },
  channel_unavailable: { action: 'none', en: 'This channel can’t take imports right now.', ar: 'لا يمكن لهذه القناة استقبال الاستيراد الآن.' },
  source_unreachable: { action: 'retry', en: 'The source didn’t answer. Please try again later.', ar: 'لم يستجب المصدر. يُرجى المحاولة لاحقًا.' },
  source_bad_response: { action: 'retry', en: 'The source sent an answer we can’t use.', ar: 'أرسل المصدر ردًّا لا يمكننا استخدامه.' },
  source_not_a_feed: { action: 'none', en: 'This address isn’t an RSS or Atom feed.', ar: 'هذا العنوان ليس موجزًا يمكن الاستيراد منه.' },
  source_forbidden: { action: 'none', en: 'The source refused access to this address.', ar: 'رفض المصدر الوصول إلى هذا العنوان.' },
  // YouTube Takeout files for a social import source (wiki TOOLS-ADMIN TA-9/TA-13)
  not_youtube: { action: 'none', en: 'Takeout files are only for YouTube sources.', ar: 'ملفات النسخة المصدَّرة لمصادر يوتيوب فقط.' },
  file_not_found: { action: 'none', en: 'We couldn’t find this file.', ar: 'لم نعثر على هذا الملف.' },
  not_a_candidate: { action: 'none', en: 'This file can’t belong to that record. Choose one of the suggested records.', ar: 'لا يمكن أن يعود هذا الملف إلى ذلك السجل. اختر أحد السجلات المقترحة.' },
  not_ambiguous: { action: 'none', en: 'This file doesn’t need a choice.', ar: 'لا يحتاج هذا الملف إلى اختيار.' },
  file_taken: { action: 'none', en: 'Another file already matched that record.', ar: 'طابق ملف آخر ذلك السجل بالفعل.' },
  not_matched: { action: 'none', en: 'Only a matched file can be uploaded.', ar: 'لا يُرفع إلا ملف تمت مطابقته.' },
  has_file: { action: 'none', en: 'That record already has its video.', ar: 'لذلك السجل مرئي بالفعل.' },
  not_uploading: { action: 'none', en: 'This file isn’t being uploaded.', ar: 'هذا الملف لا يُرفع الآن.' },
  // Content flags (wiki E20)
  content_flags_conflict: { action: 'none', en: 'A video can’t be both age-restricted and made for kids.', ar: 'لا يمكن أن يكون المرئي مقيّدًا بالعمر ومخصصًا للأطفال معًا.' },
  age_restricted_locked: { action: 'none', en: 'Our team set this age restriction, so it can’t be removed here.', ar: 'وضع فريقنا هذا التقييد العمري، لذلك لا يمكن إزالته من هنا.' },
  query_too_short: { action: 'none', en: 'Type at least two characters to search.', ar: 'اكتب حرفين على الأقل للبحث.' },
  age_rules_changed: { action: 'none', en: 'Someone else changed the ages a moment ago. Reload to see them.', ar: 'غيّر شخص آخر الأعمار قبل لحظات. أعد التحميل لرؤيتها.' },
  // Shorts extraction (wiki AUN-SHORTS-EXTRACT §5.3)
  too_many_running: { action: 'retry', en: 'Too many Shorts are being made on this channel right now. Wait for one to finish and try again.', ar: 'يجري صنع عدد كبير من المقاطع القصيرة في هذه القناة الآن. انتظر انتهاء أحدها ثم حاول مرة أخرى.' },
  range_invalid: { action: 'none', en: 'Choose a start and end time inside this video.', ar: 'اختر وقت بداية ونهاية ضمن مدة هذا المرئي.' },
  range_too_short: { action: 'none', en: 'A Short must be at least 5 seconds long.', ar: 'يجب ألا تقل مدة المقطع القصير عن ٥ ثوانٍ.' },
  range_too_long: { action: 'none', en: 'A Short can be up to 3 minutes long.', ar: 'يمكن أن يصل طول المقطع القصير إلى ٣ دقائق.' },
  framing_not_allowed: { action: 'none', en: 'Keep original framing is only available for vertical or square videos.', ar: 'الإبقاء على الإطار الأصلي متاح للمرئيات الرأسية أو المربعة فقط.' },
  source_not_ready: { action: 'retry', en: 'This video isn’t ready yet. Wait until processing finishes and try again.', ar: 'هذا المرئي ليس جاهزًا بعد. انتظر حتى تنتهي المعالجة ثم حاول مرة أخرى.' },
  source_blocked: { action: 'none', en: 'A Short can’t be made from this video right now.', ar: 'لا يمكن صنع مقطع قصير من هذا المرئي الآن.' },
  extraction_not_found: { action: 'none', en: 'We couldn’t find this Short extraction.', ar: 'لم نعثر على عملية استخراج المقطع القصير هذه.' },
  extraction_not_retryable: { action: 'none', en: 'Only a failed Short extraction can be retried.', ar: 'لا يمكن إعادة المحاولة إلا لعملية استخراج فاشلة.' },
  extraction_not_cancellable: { action: 'none', en: 'This Short extraction has already finished.', ar: 'انتهت عملية استخراج المقطع القصير هذه بالفعل.' },
  upgrade_required: { action: 'none', en: 'You’ve reached this plan’s limit for now.', ar: 'بلغت الحد المسموح به في خطتك حاليًا.' },
  // Duplicate management (AUN-DUPLICATES)
  invalid_cursor: { action: 'none', en: 'Reload the list to start from the beginning.', ar: 'أعد تحميل القائمة للبدء من أولها.' },
  stale_revision: { action: 'none', en: 'This changed while you were reviewing it. Reload to see the current matches.', ar: 'تغيّرت النتائج أثناء مراجعتها. أعد التحميل لرؤية النتائج الحالية.' },
  // Jobs dashboard (docs/admin/JOBS-DASHBOARD.md)
  job_changed: { action: 'retry', en: 'This job has changed since you opened it. It has been refreshed.', ar: 'تغيّرت هذه المهمة منذ أن فتحتها. جرى تحديثها.' },
  job_action_unsupported: { action: 'none', en: 'This can’t be done from here for this job.', ar: 'لا يمكن القيام بهذا من هنا لهذه المهمة.' },
  job_runs_to_end: { action: 'none', en: 'Deletions and channel transfers always run to the end.', ar: 'عمليات الحذف ونقل القنوات تستمر دائمًا حتى تنتهي.' },
  job_pipeline_off: { action: 'none', en: 'Retry and Cancel are turned off for this pipeline.', ar: 'إعادة المحاولة والإلغاء متوقفان لمسار العمل هذا.' },
  job_actions_off: { action: 'none', en: 'Retry and Cancel are turned off on the jobs dashboard.', ar: 'إعادة المحاولة والإلغاء متوقفان في لوحة المهام.' },
  jobs_none_to_retry: { action: 'none', en: 'There are no failed jobs to retry here.', ar: 'لا توجد هنا مهام فاشلة لإعادة محاولتها.' },
  jobs_not_ready: { action: 'retry', en: 'The jobs dashboard isn’t ready here yet. Try again in a few minutes.', ar: 'لوحة المهام غير جاهزة بعد. حاول مرة أخرى بعد دقائق.' },
  idempotency_conflict: { action: 'none', en: 'This request key already belongs to a different action.', ar: 'مفتاح الطلب هذا مرتبط بإجراء مختلف.' },
  ineligible_selection: { action: 'none', en: 'Some of these selections can’t be removed together.', ar: 'لا يمكن إزالة بعض العناصر المحددة معًا.' },
  job_in_progress: { action: 'retry', en: 'This action is already in progress.', ar: 'هذا الإجراء جارٍ بالفعل.' },
  preview_expired: { action: 'none', en: 'The preview expired. Review the current selection and try again.', ar: 'انتهت صلاحية المعاينة. راجع الاختيار الحالي وحاول مرة أخرى.' },
  deleted_by_admin: { action: 'none', en: 'An administrator removed this video.', ar: 'أزال أحد المشرفين هذا المرئي.' },
  not_deleted: { action: 'none', en: 'This video is no longer in the trash.', ar: 'هذا المرئي لم يعد في سلة المحذوفات.' },
  restore_window_expired: { action: 'none', en: 'This video can no longer be restored.', ar: 'لم تعد استعادة هذا المرئي ممكنة.' },
  // 500 family
  server_error: { action: 'retry', en: 'Something on our side failed. We’ve been told, so please try again in a moment.', ar: 'حدث خطأ من جهتنا وأُبلغنا به. يُرجى المحاولة بعد قليل.' },
  internal_error: { action: 'retry', en: 'Something on our side failed. We’ve been told, so please try again in a moment.', ar: 'حدث خطأ من جهتنا وأُبلغنا به. يُرجى المحاولة بعد قليل.' },
  // Agent access (wiki AUN-AGENTS §7.2). {limit} is filled from the body's `limit`, in the answer's language
  agent_quota_daily: { action: 'retry', en: 'You’ve reached today’s limit of {limit} agent writes. Try again tomorrow.', ar: 'بلغت الحد اليومي لعمليات الوكلاء {limit}. حاول مرة أخرى غدًا.' },
  agent_access_denied: { action: 'none', en: 'Your plan doesn’t include agent access. Use Studio instead.', ar: 'لا تشمل خطتك وصول الوكلاء. استخدم الاستوديو بدلًا من ذلك.' },
  agent_client_blocked: { action: 'none', en: 'This app has been blocked by {brand}.', ar: 'حظرت {brand} هذا التطبيق.' },
  insufficient_scope: { action: 'sign_in', en: 'This app wasn’t given permission for that. Connect it again and allow it.', ar: 'لم يُمنح هذا التطبيق صلاحية لذلك. اربطه مرة أخرى واسمح له بها.' },
  captions_too_large: { action: 'none', en: 'Subtitle files must be 16 MB or smaller.', ar: 'يجب ألا يتجاوز حجم ملف الترجمة ١٦ ميغابايت.' },
  subtitle_track_required: { action: 'update_app', en: 'This language has two subtitle tracks: your own and an automatic one. Choose which one to delete.', ar: 'لهذه اللغة ملفّا ترجمة: ملفك وملف آلي. اختر أيهما تريد حذفه.' },
  pending_subtitle_not_found: { action: 'none', en: 'These imported subtitles are no longer waiting. Refresh the page.', ar: 'لم تعد هذه الترجمة المستوردة بانتظار قرارك. حدّث الصفحة.' },
  pull_source_404: { action: 'none', en: 'The source URL returned Not Found (404). Check the link and try again.', ar: 'أرجع الرابط المصدر خطأ عدم العثور (٤٠٤). تحقّق من الرابط ثم حاول مرة أخرى.' },
  pull_timeout: { action: 'retry', en: 'Downloading from that URL timed out. Check the host speed or upload through Studio or the command line.', ar: 'انتهت مهلة التنزيل من هذا الرابط. تحقّق من استجابة الخادم أو ارفع عبر الاستوديو أو سطر الأوامر.' },
  pull_source_unreachable: { action: 'none', en: 'We couldn’t download this video URL. Check that it’s a direct HTTPS link and try again.', ar: 'تعذّر تنزيل هذا المرئي من الرابط المحدد. تأكد أنه رابط مباشر وآمن ثم حاول مرة أخرى.' },
  pull_source_too_large: { action: 'none', en: 'This file exceeds your tier’s upload size limit.', ar: 'يتجاوز حجم هذا المرئي الحد المسموح به في باقتك.' },
  // Over the plan's upload limits (#1429, admin › Creators › Tiers); `problem` says which
  upload_too_large: {
    action: 'none',
    en: 'This upload is more than your plan allows.',
    ar: 'هذا الرفع يتجاوز ما تسمح به باقتك.',
    byProblem: {
      file_too_large: { en: 'This file is larger than your plan allows. Upload a smaller file.', ar: 'هذا الملف أكبر مما تسمح به باقتك. ارفع ملفًا أصغر.' },
      video_too_long: { en: 'This video is longer than your plan allows. Upload a shorter version.', ar: 'هذا المرئي أطول مما تسمح به باقتك. ارفع نسخة أقصر منه.' },
      too_many_files: { en: 'That’s more files than your plan allows at once. Upload fewer at a time.', ar: 'هذه ملفات أكثر مما تسمح به باقتك دفعة واحدة. ارفع عددًا أقل في كل مرة.' },
    },
  },
  // One file over its size limit (community post images and GIFs, admin images, audio tracks)
  file_too_large: { action: 'none', en: 'This file is too large. Choose a smaller one.', ar: 'هذا الملف كبير جدًا. اختر ملفًا أصغر.' },
  pull_source_bad_format: { action: 'none', en: 'This URL did not point to a supported video file.', ar: 'لا يشير هذا الرابط إلى ملف مرئي مدعوم.' },
  notes_limit: { action: 'none', en: 'You’ve reached the number of notes your plan allows. Delete some notes to add new ones.', ar: 'بلغتَ عدد الملاحظات الذي تسمح به خطتك. احذف بعض الملاحظات لتضيف ملاحظات جديدة.' },
  prayer_provider_unavailable: { action: 'retry', en: 'Prayer times aren’t available right now. Please try again shortly.', ar: 'مواقيت الصلاة غير متاحة الآن. يُرجى المحاولة بعد قليل.' },
  busy: { action: 'retry', en: 'This is busy for a moment. Please try again shortly.', ar: 'هذا مشغول لحظيًا. يُرجى المحاولة بعد قليل.' },
  service_unavailable: { action: 'retry', en: 'This is unavailable for a moment. Please try again shortly.', ar: 'هذا غير متاح لحظيًا. يُرجى المحاولة بعد قليل.' },
  image_service_unavailable: { action: 'retry', en: 'Pictures can’t be checked right now. Please try again in a few minutes. If it keeps happening with this picture, choose another one.', ar: 'تعذّر فحص الصور الآن. يُرجى المحاولة بعد بضع دقائق. إن تكرر ذلك مع هذه الصورة فاختر صورة أخرى.' },
  storage_unavailable: { action: 'retry', en: 'This is unavailable for a moment. Please try again shortly.', ar: 'هذا غير متاح لحظيًا. يُرجى المحاولة بعد قليل.' },
  index_unavailable: { action: 'retry', en: 'This is unavailable for a moment. Please try again shortly.', ar: 'هذا غير متاح لحظيًا. يُرجى المحاولة بعد قليل.' },
  search_unavailable: { action: 'retry', en: 'Search is unavailable for a moment. Please try again shortly.', ar: 'البحث غير متاح لحظيًا. يُرجى المحاولة بعد قليل.' },
});

const CODE_SHAPE = /^[a-z][a-z0-9_]{1,63}$/;

/** The code for a status when the answer names none. */
export function codeForStatus(status: number): string {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 405) return 'method_not_allowed';
  if (status === 409) return 'conflict';
  if (status === 413) return 'payload_too_large';
  if (status === 422) return 'invalid_request';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'service_unavailable';
  if (status >= 500) return 'server_error';
  return 'bad_request';
}

function catalogueFor(code: string, status: number): CatalogueEntry {
  return API_ERROR_CATALOGUE[code] ?? API_ERROR_CATALOGUE[codeForStatus(status)];
}

function langOf(value?: string | null): ApiErrorLang | null {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'ar' || v.startsWith('ar-') || v.startsWith('ar_')) return 'ar';
  if (v === 'en' || v.startsWith('en-') || v.startsWith('en_')) return 'en';
  return null;
}

/**
 * The language of an error message: the language the user chose in the app, never the browser's.
 * The app's language header (X-App-Locale), else the request's own `?lang=` or `/ar/`·`/en/` path
 * prefix, else English. Accept-Language is never read: a user on the English interface with an
 * Arabic browser gets English (standing rule, as on short-links).
 */
export function negotiateErrorLang(appLocale?: string | null, url?: string | URL | null): ApiErrorLang {
  const chosen = langOf(appLocale);
  if (chosen) return chosen;
  if (url) {
    let parsed: URL | null = null;
    try {
      parsed = typeof url === 'string' ? new URL(url, 'https://local.invalid') : url;
    } catch {
      parsed = null;
    }
    if (parsed) {
      const fromQuery = langOf(parsed.searchParams.get('lang') ?? parsed.searchParams.get('locale'));
      if (fromQuery) return fromQuery;
      const first = parsed.pathname.split('/')[1] ?? '';
      if (first === 'ar' || first === 'en') return first;
    }
  }
  return 'en';
}

/** The error language of a request (X-App-Locale, else its URL, else English). */
export function errorLangOf(req: Request): ApiErrorLang {
  return negotiateErrorLang(req.headers.get('x-app-locale'), req.url);
}

/** The message for a code in a language (`feature` names the switched-off feature). */
export function apiErrorMessage(code: string, status: number, lang: ApiErrorLang, feature?: string | null, problem?: unknown): string {
  if (code === 'feature_off') return featureOffMessage(isFeatureKey(feature) ? feature : null, lang);
  const entry = catalogueFor(code, status);
  const exact = typeof problem === 'string' ? entry.byProblem?.[problem] : undefined;
  return (exact ?? entry)[lang];
}

export interface EnvelopeContext {
  status: number;
  lang: ApiErrorLang;
  /** Puts the request's brand into the message (packages/tenancy `brandText`) */
  fillBrand?: (text: string, lang: ApiErrorLang) => string;
  /** The Retry-After header already on the answer, if any */
  retryAfterHeader?: string | null;
  /** The X-Error-Ref header already on the answer, if any */
  referenceHeader?: string | null;
}

/**
 * Fills a catalogue message's `{name}` placeholders from the body's numeric fields, formatted for
 * the language (Arabic ٠–٩, no grouping). A placeholder without a number is dropped with the space
 * before it, so the sentence still reads.
 */
function fillMessage(message: string, body: Record<string, unknown>, lang: ApiErrorLang): string {
  if (!message.includes('{')) return message;
  return message.replace(/ ?\{([a-zA-Z]+)\}/g, (whole, name: string) => {
    const value = body[name];
    return typeof value === 'number' && Number.isFinite(value) ? whole.replace(`{${name}}`, formatNumber(lang, value, { useGrouping: false })) : '';
  });
}

/** True for a JSON body that is an error answer we should fill in. */
export function isErrorBody(status: number, body: unknown): body is Record<string, unknown> {
  if (status < 400 || !body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (b.success === false) return true;
  return !('success' in b) && (typeof b.error === 'string' || typeof b.code === 'string');
}

/**
 * Completes an error answer's body. Existing fields stay (old clients read them). The message
 * is the catalogue's for a known code; for a code the catalogue doesn't know, an English
 * endpoint message is kept for English callers and the status fallback is used otherwise, so an
 * Arabic interface never gets English text.
 */
export function buildErrorEnvelope(body: Record<string, unknown>, ctx: EnvelopeContext): ApiErrorBody {
  const { status, lang, fillBrand = (text) => text } = ctx;
  const legacyError = body.error;
  const explicitCode = typeof body.code === 'string' && CODE_SHAPE.test(body.code) ? body.code : null;
  const errorCode = typeof legacyError === 'string' && CODE_SHAPE.test(legacyError) ? legacyError : null;
  const chanfanaErrors = Array.isArray(body.errors);
  const code = explicitCode ?? errorCode ?? (chanfanaErrors && status === 400 ? 'invalid_request' : codeForStatus(status));
  const feature = typeof body.feature === 'string' && isFeatureKey(body.feature) ? body.feature : undefined;

  const known = code === 'feature_off' || code in API_ERROR_CATALOGUE;
  const endpointMessage = typeof body.message === 'string' && body.message.trim() ? body.message : null;
  const alreadyLocalized = body.lang === 'en' || body.lang === 'ar';
  let message: string;
  if (alreadyLocalized && endpointMessage) message = endpointMessage;
  else if (known) message = fillMessage(fillBrand(apiErrorMessage(code, status, lang, feature, body.problem), lang), body, lang);
  else if (lang === 'en' && endpointMessage && status < 500) message = endpointMessage;
  else message = apiErrorMessage(code, status, lang);

  const actionRaw = body.action;
  const action: ApiErrorAction = typeof actionRaw === 'string' && (API_ERROR_ACTIONS as readonly string[]).includes(actionRaw)
    ? (actionRaw as ApiErrorAction)
    : code === 'feature_off' ? 'none' : catalogueFor(code, status).action;

  const out: ApiErrorBody = {
    ...body,
    success: false,
    code,
    message,
    lang: alreadyLocalized && endpointMessage ? (body.lang as ApiErrorLang) : lang,
    action,
  };
  if (!('error' in body)) out.error = code;
  // A 5xx keeps no handler text: a code-shaped legacy error stays, anything else is replaced
  if (status >= 500) {
    if (typeof out.error !== 'string' || !CODE_SHAPE.test(out.error)) out.error = 'Internal server error';
    if (!(alreadyLocalized && endpointMessage)) out.message = apiErrorMessage(code, status, lang);
  }
  if (feature) out.feature = feature;
  else delete out.feature;

  const retry = typeof body.retryAfter === 'number' ? body.retryAfter : Number(ctx.retryAfterHeader);
  if (Number.isFinite(retry) && retry > 0) out.retryAfter = Math.ceil(retry);
  else delete out.retryAfter;

  const reference = typeof body.reference === 'string' ? body.reference : ctx.referenceHeader ?? undefined;
  if (reference) out.reference = reference;

  if (typeof body.helpUrl !== 'string' || !/^https:\/\//.test(body.helpUrl)) delete out.helpUrl;
  return out;
}

/** What a client reads from any error answer: never throws; no envelope → no message. */
export interface ParsedApiError {
  status: number;
  code: string;
  message?: string;
  lang?: ApiErrorLang;
  action: ApiErrorAction;
  retryAfter?: number;
  helpUrl?: string;
  reference?: string;
  feature?: FeatureKey;
}

export function parseApiError(status: number, body: unknown): ParsedApiError {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const code = typeof b.code === 'string' && CODE_SHAPE.test(b.code)
    ? b.code
    : typeof b.error === 'string' && CODE_SHAPE.test(b.error) ? b.error : `http_${status}`;
  const lang = b.lang === 'ar' || b.lang === 'en' ? b.lang : undefined;
  const action = typeof b.action === 'string' && (API_ERROR_ACTIONS as readonly string[]).includes(b.action) ? (b.action as ApiErrorAction) : 'none';
  return {
    status,
    code,
    message: lang && typeof b.message === 'string' && b.message.trim() ? b.message : undefined,
    lang,
    action,
    retryAfter: typeof b.retryAfter === 'number' && b.retryAfter > 0 ? b.retryAfter : undefined,
    helpUrl: typeof b.helpUrl === 'string' && /^https:\/\//.test(b.helpUrl) ? b.helpUrl : undefined,
    reference: typeof b.reference === 'string' ? b.reference : undefined,
    feature: typeof b.feature === 'string' && isFeatureKey(b.feature) ? b.feature : undefined,
  };
}

/** The headers an error answer varies on (its message language). */
export const API_ERROR_VARY = 'X-App-Locale';

const MAX_ENVELOPE_BODY = 64 * 1024;

/**
 * Wraps a finished error answer in the envelope (any worker, plain Fetch API). Leaves alone:
 * successes, non-JSON bodies, bodies over 64 KiB and JSON that isn't an error object.
 */
/** `fillBrand` puts the request's brand into a message that names it (packages/tenancy `brandText`). */
export async function envelopeResponse(res: Response, req: Request, fillBrand: (text: string, lang: ApiErrorLang) => string): Promise<Response> {
  if (res.status < 400 || !res.body) return res;
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) return res;
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_ENVELOPE_BODY) return res;
  let text: string;
  try {
    text = await res.clone().text();
  } catch {
    return res;
  }
  if (text.length > MAX_ENVELOPE_BODY) return res;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return res;
  }
  if (!isErrorBody(res.status, body)) return res;
  const lang = errorLangOf(req);
  const envelope = buildErrorEnvelope(body, {
    status: res.status,
    lang,
    fillBrand,
    retryAfterHeader: res.headers.get('retry-after'),
    referenceHeader: res.headers.get('x-error-ref'),
  });
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('content-language', envelope.lang);
  const vary = headers.get('vary');
  const have = new Set((vary ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean));
  if (!have.has('*')) {
    const add = API_ERROR_VARY.split(', ').filter((v) => !have.has(v.toLowerCase()));
    if (add.length) headers.set('vary', [vary, ...add].filter(Boolean).join(', '));
  }
  if (envelope.retryAfter && !headers.has('retry-after')) headers.set('retry-after', String(envelope.retryAfter));
  return new Response(JSON.stringify(envelope), { status: res.status, statusText: res.statusText, headers });
}
