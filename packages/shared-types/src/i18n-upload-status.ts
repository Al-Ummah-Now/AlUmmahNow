/**
 * After-upload status (upload page, single and batch), en/ar. Shared by the web
 * static fallback and the api-videos translation seed, like i18n-contact.ts.
 *
 * The bytes are done when these show; processing runs on the server and the
 * uploader is notified when it ends. Batch copy never invites leaving the page:
 * the other files still upload from this browser tab.
 * Placeholders: {title}, {videoTitle}, {completed}, {total}.
 *
 * Copy that replaces older strings lives here under new keys on purpose: each
 * environment's translation store (admin Translations page) overrides the
 * static strings for keys it already has, and only gains new keys.
 */

export interface UploadStatusTranslations {
  /** Single upload: heading once the bytes are uploaded */
  completeTitle: string;
  /** Single upload: what happens next while processing */
  processingBody: string;
  readyTitle: string;
  readyBody: string;
  failedTitle: string;
  failedBody: string;
  /** Step track: uploaded → processing → ready */
  steps: { uploaded: string; processing: string; ready: string; failed: string };
  /** Accessible name of the step track */
  stepsLabel: string;
  viewVideo: string;
  /** Link to the video's edit page (the studio) when processing failed */
  editVideo: string;
  uploadAnother: string;
  /** Batch row status once its bytes are uploaded */
  row: { processing: string; ready: string; failed: string };
  /** Batch: shown while any file is still uploading from this tab */
  batchKeepOpen: string;
  /** Batch: every file uploaded, some still processing */
  batchProcessing: string;
  /** Batch: every uploaded file processed */
  batchAllReady: string;
  /** Screen-reader announcements when a status changes */
  announceReady: string;
  announceFailed: string;
  /** Upload page while the bytes upload */
  uploadingKeepOpen: string;
  /** Batch: label and count of files whose bytes are uploaded (not yet watchable) */
  uploadedLabel: string;
  uploadedCount: string;
  /** The uploader's notification (center, toast) when processing ends */
  notification: { readyTitle: string; readyMessage: string; failedTitle: string; failedMessage: string };
  /** An upload's row: what it does, what is saved, and what the person can do (AUN-959) */
  line: UploadLineTranslations;
}

/** {percent}, {left} and {date} come formatted; {count} is an ICU plural */
export interface UploadLineTranslations {
  up: string;
  upOnly: string;
  slow: string;
  offline: string;
  saved: string;
  turn: string;
  turnSlow: string;
  paused: string;
  goingOn: string;
  signIn: string;
  termsNeed: string;
  finishBy: string;
  gone: string;
  goneDo: string;
  pageClosed: string;
  pageClosedDo: string;
  deleted: string;
  plan: string;
  planDo: string;
  large: string;
  largeDo: string;
  long: string;
  longDo: string;
  account: string;
  done: string;
  /** Time left, and the time to wait before trying again */
  leftSoon: string;
  leftMinutes: string;
  leftHours: string;
  leftDays: string;
  inMinutes: string;
  inHours: string;
  /** Buttons */
  pause: string;
  resume: string;
  remove: string;
  signInButton: string;
  choose: string;
  again: string;
  readTerms: string;
  cancel: string;
  /** The file chosen for an unfinished upload is another one */
  otherFile: string;
  /** More files were chosen than can wait in the list together */
  restLater: string;
  /** The list of uploads that were not finished when the page was closed */
  unfinishedTitle: string;
}

export const UPLOAD_STATUS_EN: UploadStatusTranslations = {
  completeTitle: 'Upload complete',
  processingBody: "We’re processing your video. It will be available once processing finishes, and we’ll notify you when it’s ready.",
  readyTitle: 'Your video is ready',
  readyBody: 'Processing has finished and your video is ready to watch.',
  failedTitle: "Your video couldn’t be processed",
  failedBody: "Something went wrong while we processed it. Open it in Edit Video to see what happened and what you can do.",
  steps: { uploaded: 'Uploaded', processing: 'Processing', ready: 'Ready', failed: "Couldn’t be processed" },
  stepsLabel: 'Upload progress',
  viewVideo: 'View video',
  editVideo: 'Edit Video',
  uploadAnother: 'Upload another video',
  row: { processing: 'Uploaded • Processing', ready: 'Ready', failed: "Couldn’t be processed" },
  batchKeepOpen:
    "Keep this page open until all uploads finish. Processing continues on our side after that, and we’ll notify you when each video is ready.",
  batchProcessing: "All uploads finished. We’re processing your videos and will notify you when each one is ready.",
  batchAllReady: 'All your videos are processed and ready to watch.',
  announceReady: '“{title}” is ready to watch',
  announceFailed: '“{title}” couldn’t be processed',
  uploadingKeepOpen: 'Your video is uploading. Keep this page open until the upload finishes.',
  uploadedLabel: 'Uploaded',
  uploadedCount: '{completed} of {total} uploaded',
  notification: {
    readyTitle: 'Video ready',
    readyMessage: 'Your video “{videoTitle}” is ready to watch',
    failedTitle: 'Processing failed',
    failedMessage: '“{videoTitle}” couldn’t be processed',
  },
  line: {
    up: '{percent} uploaded, {left}',
    upOnly: '{percent} uploaded',
    slow: 'Your internet is slow. Your video is still uploading.',
    offline: 'Waiting for internet. Your upload will continue on its own.',
    saved: '{percent} is saved.',
    turn: 'Waiting its turn',
    turnSlow: 'On slow internet, videos upload one at a time.',
    paused: 'Paused. {percent} is saved.',
    goingOn: 'Continuing from {percent}',
    signIn: 'Sign in to finish this upload.',
    termsNeed: 'Agree to the Creator Terms to start this upload.',
    finishBy: 'Finish it by {date}, or it is removed.',
    gone: 'The video file is no longer on this device.',
    goneDo: 'Choose it again to finish the upload.',
    pageClosed: 'The page was closed. {percent} is saved.',
    pageClosedDo: 'Choose the same video file to continue.',
    deleted: 'This video was deleted, so its upload stopped.',
    plan: 'Your channel can’t take more videos right now.',
    planDo: 'Try again in {time}.',
    large: 'This video is too large for your channel.',
    largeDo: 'Choose a smaller file.',
    long: 'This video is too long for your channel.',
    longDo: 'Choose a shorter one.',
    account: 'This account can’t upload right now.',
    done: 'Uploaded. We’re getting the video ready.',
    leftSoon: 'less than a minute left',
    leftMinutes: 'about {count, plural, one {# minute} other {# minutes}} left',
    leftHours: 'about {count, plural, one {# hour} other {# hours}} left',
    leftDays: 'about {count, plural, one {# day} other {# days}} left',
    inMinutes: '{count, plural, one {# minute} other {# minutes}}',
    inHours: '{count, plural, one {# hour} other {# hours}}',
    pause: 'Pause',
    resume: 'Resume',
    remove: 'Remove',
    signInButton: 'Sign in',
    choose: 'Choose the video',
    again: 'Try again',
    readTerms: 'Read the Terms',
    cancel: 'Cancel upload',
    otherFile: 'This is another file. Choose the same video file to continue.',
    restLater: 'The first videos are in the list. Add the others when these finish.',
    unfinishedTitle: 'Unfinished uploads',
  },
};

export const UPLOAD_STATUS_AR: UploadStatusTranslations = {
  completeTitle: 'اكتمل الرفع',
  processingBody: 'نعالج المرئي الآن. سيكون متاحًا عند انتهاء المعالجة، وسنُعلمك حين يصبح جاهزًا.',
  readyTitle: 'المرئي جاهز',
  readyBody: 'انتهت المعالجة والمرئي جاهز للمشاهدة.',
  failedTitle: 'تعذّرت معالجة المرئي',
  failedBody: 'حدث خطأ أثناء المعالجة. افتحه في «تعديل المرئي» لمعرفة ما حدث وما يمكنك فعله.',
  steps: { uploaded: 'تم الرفع', processing: 'المعالجة', ready: 'جاهز', failed: 'تعذّرت المعالجة' },
  stepsLabel: 'مراحل الرفع',
  viewVideo: 'مشاهدة المرئي',
  editVideo: 'تعديل المرئي',
  uploadAnother: 'رفع مرئي آخر',
  row: { processing: 'تم الرفع، قيد المعالجة', ready: 'جاهز', failed: 'تعذّرت المعالجة' },
  batchKeepOpen:
    'أبقِ هذه الصفحة مفتوحة حتى تنتهي جميع عمليات الرفع. تستمر المعالجة لدينا بعد ذلك، وسنُعلمك حين يصبح كل مرئي جاهزًا.',
  batchProcessing: 'انتهت جميع عمليات الرفع. نعالج المرئيات الآن وسنُعلمك حين يصبح كل منها جاهزًا.',
  batchAllReady: 'تمت معالجة جميع المرئيات وهي جاهزة للمشاهدة.',
  announceReady: '«{title}» جاهز للمشاهدة',
  announceFailed: 'تعذّرت معالجة «{title}»',
  uploadingKeepOpen: 'يجري رفع المرئي. أبقِ هذه الصفحة مفتوحة حتى ينتهي الرفع.',
  uploadedLabel: 'تم الرفع',
  uploadedCount: 'تم رفع {completed} من {total}',
  notification: {
    readyTitle: 'المرئي جاهز',
    readyMessage: 'المرئي «{videoTitle}» جاهز للمشاهدة',
    failedTitle: 'تعذّرت المعالجة',
    failedMessage: 'تعذّرت معالجة «{videoTitle}»',
  },
  line: {
    up: 'رُفع {percent}، {left}',
    upOnly: 'رُفع {percent}',
    slow: 'الإنترنت بطيء لديك، والرفع مستمر.',
    offline: 'بانتظار الإنترنت. سيُكمل الرفع تلقائيًا.',
    saved: 'حُفظ {percent}.',
    turn: 'بانتظار دوره',
    turnSlow: 'عند بطء الإنترنت تُرفع المرئيات واحدًا بعد الآخر.',
    paused: 'متوقف مؤقتًا. حُفظ {percent}.',
    goingOn: 'يُكمل الرفع من {percent}',
    signIn: 'سجّل الدخول لإكمال هذا الرفع.',
    termsNeed: 'وافق على شروط المنشئين لبدء هذا الرفع.',
    finishBy: 'أكمله قبل نهاية {date}، وإلا أُزيل.',
    gone: 'لم يعد ملف المرئي موجودًا على هذا الجهاز.',
    goneDo: 'اختره من جديد لإكمال الرفع.',
    pageClosed: 'أُغلقت الصفحة. حُفظ {percent}.',
    pageClosedDo: 'اختر ملف المرئي نفسه للمتابعة.',
    deleted: 'حُذف هذا المرئي، فتوقف رفعه.',
    plan: 'لا يمكن لقناتك استقبال مرئيات أخرى الآن.',
    planDo: 'أعد المحاولة بعد {time}.',
    large: 'هذا المرئي أكبر مما تسمح به قناتك.',
    largeDo: 'اختر ملفًا أصغر.',
    long: 'هذا المرئي أطول مما تسمح به قناتك.',
    longDo: 'اختر مرئيًا أقصر.',
    account: 'لا يمكن الرفع من هذا الحساب الآن.',
    done: 'اكتمل الرفع. نجهّز المرئي الآن.',
    leftSoon: 'بقي أقل من دقيقة',
    leftMinutes: 'بقي نحو {count, plural, one {دقيقة} two {دقيقتين} few {# دقائق} many {# دقيقة} other {# دقيقة}}',
    leftHours: 'بقي نحو {count, plural, one {ساعة} two {ساعتين} few {# ساعات} many {# ساعة} other {# ساعة}}',
    leftDays: 'بقي نحو {count, plural, one {يوم} two {يومين} few {# أيام} many {# يومًا} other {# يوم}}',
    inMinutes: '{count, plural, one {دقيقة} two {دقيقتين} few {# دقائق} many {# دقيقة} other {# دقيقة}}',
    inHours: '{count, plural, one {ساعة} two {ساعتين} few {# ساعات} many {# ساعة} other {# ساعة}}',
    pause: 'إيقاف مؤقت',
    resume: 'استئناف',
    remove: 'إزالة',
    signInButton: 'تسجيل الدخول',
    choose: 'اختيار المرئي',
    again: 'إعادة المحاولة',
    readTerms: 'قراءة الشروط',
    cancel: 'إلغاء الرفع',
    otherFile: 'هذا ملف آخر. اختر ملف المرئي نفسه للمتابعة.',
    restLater: 'المرئيات الأولى في القائمة. أضف البقية عند انتهاء هذه.',
    unfinishedTitle: 'عمليات رفع لم تكتمل',
  },
};
