/**
 * Captions in Studio (AUN-CAPTIONS §3.1, §3.3, caption versions), en/ar. Shared by the web static fallback and
 * the api-videos translation seed, like i18n-upload-status.ts.
 * Placeholders: {count}, {language}, {time}, {list}.
 */

export interface CaptionsTranslations {
  /** Every transcription, translation, upload and import is a version of its own */
  versions: {
    title: string;
    hint: string;
    /** {number} */
    name: string;
    /** {number}: the one viewers get in the language */
    seen: string;
    seenNone: string;
    /** What made it (CaptionVersionKind) */
    kind: { transcribe: string; translate: string; upload: string; device: string; import: string; review: string };
    state: { in_progress: string; failed: string; published: string; outdated: string; unpublished: string };
    edited: string;
    /** {count} */
    lines: string;
    /** {name}: who made it */
    by: string;
    /** {number} {language}: the version a translation was made from */
    from: string;
    /** At work without steps of its own (a transcript or an import being taken in) */
    preparing: string;
    /** {name}: the version an action is for, in the actions' accessible names */
    named: string;
    open: string;
    publish: string;
    publishChanges: string;
    unpublish: string;
    translate: string;
    more: string;
    /** {format} */
    download: string;
    copyId: string;
    copied: string;
    copyFailed: string;
    delete: string;
    /** Under a published version's Delete, which is off */
    deletePublished: string;
    /** {number} */
    deleteTitle: string;
    /** {number} {language} */
    deleteBody: string;
    /** {number} */
    published: string;
    /** {number} {language} */
    unpublished: string;
    /** {number} {language}: a run finished */
    ready: string;
    /** {count} */
    showAll: string;
    showFewer: string;
    /** The language viewers get first */
    makeDefault: string;
    actionFailed: string;
  };
  /** {count} Quran suggestions not confirmed yet */
  quranPending: string;
  publishFailed: string;
  loadFailed: string;
  /** The version changed elsewhere since it was opened */
  conflict: string;
  reload: string;
  /** Saving a caption file in Studio (QF 2026-11-22: one video, one language per file) */
  download: {
    vtt: string;
    srt: string;
    failed: string;
  };
  /** Making a version of the video review's automatic transcript (#1296) */
  claim: {
    title: string;
    body: string;
    languageLabel: string;
    action: string;
    failed: { transcript_gone: string; failed: string };
    requestFailed: string;
  };
  /** Transcribing a video on request (§3.1, caption minutes) */
  jobs: {
    title: string;
    body: string;
    languageLabel: string;
    action: string;
    confirmTitle: string;
    /** {minutes} {remaining} */
    cost: string;
    /** {minutes}: no monthly limit */
    costUnlimited: string;
    /** {minutes} {remaining} {over}: the job costs more than is left */
    costOver: string;
    /** The video's length isn't known yet */
    notReady: string;
    /** {used} {limit} {date} */
    meter: string;
    meterUnlimited: string;
    /** Accessible name of the meter */
    meterLabel: string;
    /** {used} {limit} {over}: the balance is below 0 */
    meterOver: string;
    /** {count}: minutes charged to a job still running */
    meterHeld: string;
    /** {count} minutes left on extra grants */
    meterPacks: string;
    meterWarning: string;
    /** Balance 0 or below, with an overdraft: {over} {date} */
    outOver: string;
    /** Balance exactly 0: {date} */
    outUsed: string;
    /** waiting_budget reads exactly like queued: people are never told about the site's caption budget */
    step: {
      queued: string;
      waiting_budget: string;
      extracting: string;
      /** {done} {total} */
      transcribing: string;
      transcribingStart: string;
      /** {done} {total}: batches of a translation */
      translating: string;
      translatingStart: string;
      postprocessing: string;
    };
    cancel: string;
    cancelTitle: string;
    cancelBody: string;
    cancelConfirm: string;
    keep: string;
    cancelled: string;
    finishing: string;
    failed: {
      audio_unavailable: string;
      transcription_failed: string;
      no_speech: string;
      language_unsupported: string;
      draft_exists: string;
      video_gone: string;
      source_missing: string;
      source_changed: string;
      translation_failed: string;
      failed: string;
    };
    /** {minutes} */
    refunded: string;
    tryAgain: string;
    paused: string;
    requestFailed: string;
    cancelFailed: string;
  };
  editor: {
    /** {language} */
    title: string;
    banner: string;
    /** On the version viewers see */
    bannerPublished: string;
    saved: string;
    saving: string;
    unsaved: string;
    saveFailed: string;
    retry: string;
    close: string;
    undo: string;
    redo: string;
    find: string;
    replaceWith: string;
    replaceAll: string;
    /** {count} */
    replaced: string;
    /** {count} */
    confirmAll: string;
    mergeNext: string;
    split: string;
    deleteCue: string;
    /** Labels of the two nudge groups */
    start: string;
    end: string;
    startEarlier: string;
    startLater: string;
    endEarlier: string;
    endLater: string;
    /** {time} */
    playFrom: string;
    cueText: string;
    /** Accessible name of the cue list */
    cueList: string;
    empty: string;
    /** Publish from the editor: the saved version is published */
    publishSaved: string;
  };
  quran: {
    label: string;
    suggested: string;
    possible: string;
    confirmed: string;
    basmala: string;
    accept: string;
    notQuran: string;
    changeRef: string;
    applyRef: string;
    cancel: string;
    refLabel: string;
    refPlaceholder: string;
    refInvalid: string;
    refChecking: string;
    /** {list} */
    appearsIn: string;
    checkOnQuranCom: string;
    officialText: string;
    unconfirmedHint: string;
    textUnavailable: string;
    /** QF's short credit, linked to https://quran.foundation/ (QF 2026-11-23) */
    attribution: string;
    /** Screen-reader name of the credit link */
    attributionLinkLabel: string;
    /** Names the Arabic text the card shows */
    textEdition: string;
    /** On a translated draft: {name} is the Quran Foundation translation its viewers see there */
    translationEdition: string;
  };
  /** Translating a caption version into other languages (§3.3, caption minutes) */
  translate: {
    action: string;
    /** {number}: the version it starts from */
    title: string;
    /** {language}: its language */
    body: string;
    languagesLabel: string;
    /** {count}: the most languages one request may ask for */
    limit: string;
    /** 409 language_cap: the video already has the most translation languages the admin allows ({max}) */
    languageCap: string;
    /** 400 language_not_offered: the admin does not offer this target language ({language}) */
    languageNotOffered: string;
    /** {minutes} {remaining} */
    cost: string;
    /** {minutes} */
    costUnlimited: string;
    /** {minutes} {remaining} {over} */
    costOver: string;
    quranNote: string;
    confirm: string;
    confirmTitle: string;
    cancel: string;
    started: string;
    cancelled: string;
    requestFailed: string;
    notReady: string;
    noMinutes: string;
    review: string;
    cueNeedsReview: string;
    markReviewed: string;
    oneLineNeedsReview: string;
    /** {count}: flagged lines in the draft */
    linesNeedReview: string;
    cancelTitle: string;
    cancelBody: string;
    cancelConfirm: string;
    keep: string;
  };
  /** The Translate button beside titles and descriptions (§3.4, O5) */
  inline: {
    working: string;
    hint: string;
    replaceTitle: string;
    /** {language} */
    replaceBody: string;
    replace: string;
    keep: string;
    /** The site's budget is spent: a plain "not now", never the cap */
    budget: string;
    failed: string;
    quranKept: string;
  };
  /** The track viewers get in a language */
  tracks: {
    actionFailed: string;
  };
  /** An imported file that differs from the creator's own captions; {language} */
  pending: {
    title: string;
    body: string;
    /** {date}, {count} lines */
    details: string;
    use: string;
    keep: string;
    download: string;
    useTitle: string;
    useBody: string;
    keepTitle: string;
    keepBody: string;
  };
  /** Viewers: the caption menu and translated titles (§3.5, §5.9) */
  viewer: {
    /** After the language of a machine track: "English (auto-translated)", "English (auto-generated)" */
    autoTranslated: string;
    autoGenerated: string;
    translatedTitle: string;
    showOriginal: string;
    showTranslation: string;
  };
  /** Channel settings: the Quran translation shown in translated tracks (O7) and viewer-title opt-out */
  channelSettings: {
    title: string;
    hint: string;
    quranTitle: string;
    quranHint: string;
    language: string;
    edition: string;
    sourceChannel: string;
    sourcePlatform: string;
    sourceDefault: string;
    save: string;
    reset: string;
    saved: string;
    failed: string;
    unavailable: string;
    addLanguage: string;
    viewerTitles: string;
    viewerTitlesHint: string;
  };
}

export const CAPTIONS_EN: CaptionsTranslations = {
  versions: {
    title: 'Caption versions',
    hint: 'Every transcription, translation and upload is kept as its own version. Viewers see the one you publish in each language.',
    name: 'Version {number}',
    seen: 'Viewers see Version {number}.',
    seenNone: 'Viewers have no captions in this language yet.',
    kind: {
      transcribe: 'Automatic transcription',
      translate: 'Automatic translation',
      upload: 'Uploaded file',
      device: 'Transcribed on your computer',
      import: 'Imported file',
      review: 'From the automatic transcript',
    },
    state: { in_progress: 'In progress', failed: 'Failed', published: 'Published', outdated: 'Edited since publishing', unpublished: 'Not published' },
    edited: 'Edited',
    lines: '{count, plural, one {# line} other {# lines}}',
    by: 'By {name}',
    from: 'From Version {number} · {language}',
    preparing: 'Preparing',
    named: '{action} ({name})',
    open: 'Open',
    publish: 'Publish',
    publishChanges: 'Publish changes',
    unpublish: 'Unpublish',
    translate: 'Translate from this',
    more: 'More actions',
    download: 'Download {format}',
    copyId: 'Copy ID',
    copied: 'ID copied.',
    copyFailed: "Couldn’t copy the ID. Try again.",
    delete: 'Delete',
    deletePublished: 'Unpublish it or publish another version first',
    deleteTitle: 'Delete Version {number}?',
    deleteBody: 'Version {number} in {language} and its edits are deleted for good. Your other versions stay, and so do translations made from it.',
    published: 'Viewers now see Version {number}.',
    unpublished: 'Viewers no longer have captions in {language}. Version {number} is still here to publish again.',
    ready: 'Version {number} in {language} is ready to check.',
    showAll: 'Show all {count} versions',
    showFewer: 'Show fewer',
    makeDefault: 'Set as default',
    actionFailed: 'That didn’t work. Try again.',
  },
  quranPending: '{count, plural, one {# Quran suggestion} other {# Quran suggestions}} to check',
  publishFailed: "Couldn’t publish this version. Try again.",
  loadFailed: "Couldn’t load the captions.",
  conflict: 'This version was changed in another window. Reload it to continue.',
  reload: 'Reload',
  download: {
    vtt: 'WebVTT (.vtt)',
    srt: 'SubRip (.srt)',
    failed: "Couldn’t download the captions. Try again.",
  },
  claim: {
    title: 'Automatic transcript',
    body: 'Your video was transcribed automatically when it was checked. Make a caption version of the transcript, check it and publish it. Quran in it is shown as the official text once you confirm it.',
    languageLabel: 'Language spoken in the video',
    action: 'Use the transcript',
    failed: {
      transcript_gone: 'The automatic transcript is no longer available.',
      failed: "Couldn’t use the transcript. Our team has been told.",
    },
    requestFailed: "Couldn’t use the transcript. Try again.",
  },
  jobs: {
    title: 'Transcribe this video',
    body: 'Get captions from what is said in the video. Each run makes a new version to check and publish, and Quran in it is shown as the official text once you confirm it.',
    languageLabel: 'Language spoken in the video',
    action: 'Transcribe',
    confirmTitle: 'Transcribe this video?',
    cost: 'This uses {minutes} of your {remaining, plural, one {# remaining caption minute} other {# remaining caption minutes}}.',
    costUnlimited: 'This uses {minutes, plural, one {# caption minute} other {# caption minutes}}. Your plan has no monthly limit.',
    costOver: "This uses {minutes, plural, one {# minute} other {# minutes}} and you have {remaining} left. You’ll go {over, plural, one {# minute} other {# minutes}} over, and that comes off next month’s minutes.",
    notReady: 'You can transcribe the video once it has finished processing.',
    meter: 'Caption minutes: {used} / {limit} this month • resets {date}',
    meterUnlimited: 'Caption minutes: no monthly limit',
    meterLabel: 'Caption minutes used this month',
    meterOver: 'Caption minutes: {used} / {limit} this month • {over} over',
    meterHeld: 'Includes {count, plural, one {# minute} other {# minutes}} for the transcription in progress.',
    meterPacks: '+{count, plural, one {# extra minute} other {# extra minutes}}',
    meterWarning: "You’ve used most of this month’s caption minutes.",
    outOver: "You’re {over, plural, one {# minute} other {# minutes}} over this month’s caption minutes. You can transcribe again when your minutes reset on {date}, and the overdraft comes off them first.",
    outUsed: "You’ve used all of this month’s caption minutes. They reset on {date}.",
    step: {
      queued: 'Waiting to start',
      waiting_budget: 'Waiting to start',
      extracting: 'Preparing audio',
      transcribing: 'Transcribing: {done} of {total}',
      transcribingStart: 'Transcribing',
      translating: 'Translating: {done} of {total}',
      translatingStart: 'Translating',
      postprocessing: 'Checking Quran',
    },
    cancel: 'Cancel',
    cancelTitle: 'Cancel the transcription?',
    cancelBody: 'The caption minutes it holds come back to you.',
    cancelConfirm: 'Cancel transcription',
    keep: 'Keep transcribing',
    cancelled: 'Transcription canceled. The minutes are back.',
    finishing: "It’s almost done: the captions are being written, so it can’t be canceled now.",
    failed: {
      audio_unavailable: "We couldn’t get the audio of this video.",
      transcription_failed: "The transcription didn’t work.",
      no_speech: 'No speech was found in this video.',
      language_unsupported: 'Captions are not available in the language spoken in this video.',
      draft_exists: 'Captions in this language already exist.',
      video_gone: 'This video is no longer available.',
      source_missing: 'The version to translate is gone.',
      source_changed: 'The version changed while it was being translated. Translate it again.',
      translation_failed: "The translation didn’t work.",
      failed: "The transcription didn’t work. Our team has been told.",
    },
    refunded: '{minutes, plural, one {Your # caption minute was given back.} other {Your # caption minutes were given back.}}',
    tryAgain: 'Try again',
    paused: 'Transcription is paused right now. Try again later.',
    requestFailed: "Couldn’t start the transcription. Try again.",
    cancelFailed: "Couldn’t cancel the transcription. Try again.",
  },
  editor: {
    title: 'Edit {language} captions',
    banner: "Viewers don’t see this version until you publish it.",
    bannerPublished: 'Viewers see this version. Your changes show once you publish them.',
    saved: 'Saved',
    saving: 'Saving…',
    unsaved: 'Unsaved changes',
    saveFailed: "Couldn’t save your changes.",
    retry: 'Try again',
    close: 'Close',
    undo: 'Undo',
    redo: 'Redo',
    find: 'Find',
    replaceWith: 'Replace with',
    replaceAll: 'Replace all',
    replaced: '{count} replaced',
    confirmAll: 'Confirm all suggested ({count})',
    mergeNext: 'Merge with next',
    split: 'Split at cursor',
    deleteCue: 'Delete caption',
    start: 'Start',
    end: 'End',
    startEarlier: 'Start {step} s earlier',
    startLater: 'Start {step} s later',
    endEarlier: 'End {step} s earlier',
    endLater: 'End {step} s later',
    playFrom: 'Play from {time}',
    cueText: 'Caption text',
    cueList: 'Captions',
    empty: 'This version has no captions.',
    publishSaved: 'Publish',
  },
  quran: {
    label: 'Quran',
    suggested: 'Suggested',
    possible: 'Possible Quran',
    confirmed: 'Confirmed',
    basmala: 'Basmala',
    accept: 'Confirm',
    notQuran: 'Not Quran',
    changeRef: 'Different reference',
    applyRef: 'Use this reference',
    cancel: 'Cancel',
    refLabel: 'Surah and ayah',
    refPlaceholder: 'e.g. 3:166 or 3:166-167',
    refInvalid: 'Enter a surah and ayah, like 3:166 or 3:166-167.',
    refChecking: 'Checking…',
    appearsIn: 'These words also appear in {list}',
    checkOnQuranCom: 'Check on quran.com',
    officialText: 'Official text',
    unconfirmedHint: 'Until you confirm it, viewers see the reference with a quran.com link, not the text.',
    textUnavailable: "The official text isn’t available right now. Viewers see the reference.",
    attribution: 'Source: Quran Foundation',
    attributionLinkLabel: 'Source: Quran Foundation (opens in a new tab)',
    textEdition: 'Quran text: Uthmani (Hafs)',
    translationEdition: 'Translation shown to viewers: {name}',
  },
  translate: {
    action: 'Translate',
    title: 'Translate Version {number}',
    body: 'Machine-translate this {language} version into other languages. Each translation is a new version you check before publishing.',
    languagesLabel: 'Languages',
    limit: 'This video can have up to {count} translation languages.',
    languageCap: 'This video already has the most translation languages allowed ({max}).',
    languageNotOffered: 'Captions can’t be translated into {language}.',
    cost: 'Uses {minutes, plural, one {# caption minute} other {# caption minutes}}. {remaining} left this month.',
    costUnlimited: 'Uses {minutes, plural, one {# caption minute} other {# caption minutes}} (no monthly limit).',
    costOver: 'Uses {minutes, plural, one {# caption minute} other {# caption minutes}}, {over} more than the {remaining} you have left. The extra comes off next month.',
    quranNote: 'Quran is never machine-translated: confirmed ayat show in the translation your channel picked, with its name.',
    confirm: 'Translate',
    cancel: 'Cancel',
    confirmTitle: 'Translate this version?',
    started: 'Translation started. Each language has its new version below.',
    cancelled: 'Translation canceled. The minutes are back.',
    requestFailed: "The translation couldn’t start. Try again.",
    notReady: "This video’s length isn’t known yet. Try again once it has finished processing.",
    noMinutes: "You don’t have enough caption minutes to translate.",
    review: 'Machine translation: check it before publishing.',
    cueNeedsReview: 'Translation needs review',
    markReviewed: 'Mark reviewed',
    oneLineNeedsReview: '1 line needs review',
    linesNeedReview: '{count} lines need review',
    cancelTitle: 'Cancel the translation?',
    cancelBody: 'The caption minutes it holds come back to you.',
    cancelConfirm: 'Cancel translation',
    keep: 'Keep translating',
  },
  inline: {
    working: 'Translating…',
    hint: 'Machine translation: review it before saving.',
    replaceTitle: 'Replace your text?',
    replaceBody: 'The {language} field already has text. Replace it with the translation?',
    replace: 'Replace',
    keep: 'Keep mine',
    budget: 'Couldn’t translate right now. Try again later.',
    failed: "Couldn’t translate. Try again.",
    quranKept: 'Quran in {…} was kept as written.',
  },
  tracks: {
    actionFailed: 'That didn’t work. Try again.',
  },
  pending: {
    title: 'Imported {language} captions differ from yours',
    body: 'Viewers still see your current captions. Use the imported file instead, or keep what you have.',
    details: 'Imported {date} · {count, plural, one {# line} other {# lines}}',
    use: 'Use imported captions',
    keep: 'Keep current',
    download: 'Download import',
    useTitle: 'Use the imported {language} captions?',
    useBody: 'Viewers get the imported file. Your current {language} captions stay as a version you can publish again.',
    keepTitle: 'Discard the import?',
    keepBody: 'Your current {language} captions stay and the imported file is deleted.',
  },
  viewer: {
    autoTranslated: 'auto-translated',
    autoGenerated: 'auto-generated',
    translatedTitle: 'Auto-translated',
    showOriginal: 'Show original',
    showTranslation: 'Show translation',
  },
  channelSettings: {
    title: 'Translation',
    hint: 'How translations of your videos appear to viewers.',
    quranTitle: 'Quran translation',
    quranHint: 'In machine-translated caption tracks, confirmed ayat show this Quran Foundation translation with its name. Arabic tracks show the Arabic text.',
    language: 'Language',
    edition: 'Translation',
    sourceChannel: 'Your choice',
    sourcePlatform: 'Site default',
    sourceDefault: 'Default',
    save: 'Save',
    reset: 'Use the default',
    saved: 'Saved.',
    failed: "Couldn’t save. Try again.",
    unavailable: "Quran translations can’t be loaded right now. Try again later.",
    addLanguage: 'Add a language',
    viewerTitles: 'Let viewers see machine-translated titles',
    viewerTitlesHint: "When a video has no title in a viewer’s language, they may see a labeled machine translation with “Show original”.",
  },
};

export const CAPTIONS_AR: CaptionsTranslations = {
  versions: {
    title: 'نسخ الترجمة',
    hint: 'كل تفريغ وترجمة وملف مرفوع نسخة مستقلة محفوظة. ويرى المشاهدون النسخة التي تنشرها في كل لغة.',
    name: 'النسخة {number}',
    seen: 'يرى المشاهدون النسخة {number}.',
    seenNone: 'لا تظهر للمشاهدين ترجمة بهذه اللغة بعد.',
    kind: {
      transcribe: 'تفريغ تلقائي',
      translate: 'ترجمة تلقائية',
      upload: 'ملف مرفوع',
      device: 'فُرِّغت على حاسوبك',
      import: 'ملف مستورد',
      review: 'من النص التلقائي',
    },
    state: { in_progress: 'قيد الإعداد', failed: 'لم تنجح', published: 'منشورة', outdated: 'عُدّلت بعد النشر', unpublished: 'غير منشورة' },
    edited: 'معدّلة',
    lines: '{count, plural, one {سطر واحد} two {سطران} few {# أسطر} many {# سطرًا} other {# سطر}}',
    by: 'أعدّها {name}',
    from: 'من النسخة {number}، {language}',
    preparing: 'جارٍ التجهيز',
    named: '{action} ({name})',
    open: 'فتح',
    publish: 'نشر',
    publishChanges: 'نشر التعديلات',
    unpublish: 'إلغاء النشر',
    translate: 'ترجمة من هذه النسخة',
    more: 'إجراءات أخرى',
    download: 'تنزيل {format}',
    copyId: 'نسخ المعرّف',
    copied: 'نُسخ المعرّف.',
    copyFailed: 'تعذّر نسخ المعرّف. حاول مرة أخرى.',
    delete: 'حذف',
    deletePublished: 'ألغِ نشرها أو انشر نسخة أخرى أولًا',
    deleteTitle: 'حذف النسخة {number}؟',
    deleteBody: 'ستُحذف النسخة {number} باللغة {language} وتعديلاتها نهائيًا. وتبقى نسخك الأخرى والترجمات المأخوذة منها.',
    published: 'يرى المشاهدون الآن النسخة {number}.',
    unpublished: 'لم تعد تظهر للمشاهدين ترجمة باللغة {language}. وتبقى النسخة {number} هنا لتنشرها متى شئت.',
    ready: 'النسخة {number} باللغة {language} جاهزة للمراجعة.',
    showAll: 'عرض كل النسخ ({count})',
    showFewer: 'عرض أقل',
    makeDefault: 'تعيين كافتراضية',
    actionFailed: 'تعذّر إتمام ذلك. حاول مرة أخرى.',
  },
  quranPending: '{count, plural, one {اقتراح واحد من القرآن} two {اقتراحان من القرآن} few {# اقتراحات من القرآن} many {# اقتراحًا من القرآن} other {# اقتراح من القرآن}} بحاجة إلى مراجعة',
  publishFailed: 'تعذّر نشر هذه النسخة. حاول مرة أخرى.',
  loadFailed: 'تعذّر تحميل الترجمة.',
  conflict: 'عُدّلت هذه النسخة في نافذة أخرى. أعد تحميلها للمتابعة.',
  reload: 'إعادة التحميل',
  download: {
    vtt: 'WebVTT (.vtt)',
    srt: 'SubRip (.srt)',
    failed: 'تعذّر تنزيل الترجمة. حاول مرة أخرى.',
  },
  claim: {
    title: 'النص التلقائي',
    body: 'فُرِّغ مرئيك تلقائيًا عند فحصه. اجعل النص نسخةً للترجمة، وراجعها ثم انشرها. ويظهر القرآن فيه بالنص الرسمي بعد أن تؤكده.',
    languageLabel: 'لغة الكلام في المرئي',
    action: 'استخدام النص',
    failed: {
      transcript_gone: 'لم يعد النص التلقائي متاحًا.',
      failed: 'تعذّر استخدام النص، وأُبلغ فريقنا.',
    },
    requestFailed: 'تعذّر استخدام النص. حاول مرة أخرى.',
  },
  jobs: {
    title: 'تفريغ هذا المرئي',
    body: 'احصل على ترجمة مما يُقال في المرئي. كل تفريغ نسخة جديدة تراجعها ثم تنشرها، ويظهر القرآن فيها بالنص الرسمي بعد أن تؤكده.',
    languageLabel: 'لغة الكلام في المرئي',
    action: 'تفريغ',
    confirmTitle: 'تفريغ هذا المرئي؟',
    cost: 'يستهلك هذا {minutes, plural, one {دقيقة تفريغ واحدة} two {دقيقتي تفريغ} few {# دقائق تفريغ} many {# دقيقة تفريغ} other {# دقيقة تفريغ}} من أصل {remaining, plural, one {دقيقة واحدة متبقية لك} two {دقيقتين متبقيتين لك} few {# دقائق متبقية لك} many {# دقيقة متبقية لك} other {# دقيقة متبقية لك}}.',
    costUnlimited: 'يستهلك هذا {minutes, plural, one {دقيقة تفريغ واحدة} two {دقيقتي تفريغ} few {# دقائق تفريغ} many {# دقيقة تفريغ} other {# دقيقة تفريغ}}. ليس لخطتك حد شهري.',
    costOver: 'يستهلك هذا {minutes, plural, one {دقيقة واحدة} two {دقيقتين} few {# دقائق} many {# دقيقة} other {# دقيقة}}، والمتبقي لك {remaining, plural, one {دقيقة واحدة} two {دقيقتان} few {# دقائق} many {# دقيقة} other {# دقيقة}}، فتتجاوز رصيدك {over, plural, one {بدقيقة واحدة تُخصم} two {بدقيقتين تُخصم} few {بـ # دقائق تُخصم} many {بـ # دقيقة تُخصم} other {بـ # دقيقة تُخصم}} من دقائق الشهر القادم.',
    notReady: 'يمكنك تفريغ المرئي بعد انتهاء معالجته.',
    meter: 'دقائق التفريغ: {used} من {limit} هذا الشهر، تتجدد في {date}',
    meterUnlimited: 'دقائق التفريغ: بلا حد شهري',
    meterLabel: 'دقائق التفريغ المستهلكة هذا الشهر',
    meterOver: 'دقائق التفريغ: {used} من {limit} هذا الشهر، تجاوز بـ {over}',
    meterHeld: 'يشمل {count, plural, one {دقيقة واحدة} two {دقيقتين} few {# دقائق} many {# دقيقة} other {# دقيقة}} للتفريغ الجاري.',
    meterPacks: '{count, plural, one {دقيقة إضافية واحدة} two {دقيقتان إضافيتان} few {# دقائق إضافية} many {# دقيقة إضافية} other {# دقيقة إضافية}}',
    meterWarning: 'استهلكت معظم دقائق التفريغ لهذا الشهر.',
    outOver: 'تجاوزت دقائق التفريغ لهذا الشهر {over, plural, one {بدقيقة واحدة} two {بدقيقتين} few {بـ # دقائق} many {بـ # دقيقة} other {بـ # دقيقة}}. يمكنك التفريغ مجددًا حين تتجدد دقائقك في {date}، ويُخصم التجاوز منها أولًا.',
    outUsed: 'استهلكت كل دقائق التفريغ لهذا الشهر. تتجدد في {date}.',
    step: {
      queued: 'في انتظار البدء',
      waiting_budget: 'في انتظار البدء',
      extracting: 'جارٍ تجهيز الصوت',
      transcribing: 'جارٍ التفريغ: {done} من {total}',
      transcribingStart: 'جارٍ التفريغ',
      translating: 'جارٍ الترجمة: {done} من {total}',
      translatingStart: 'جارٍ الترجمة',
      postprocessing: 'جارٍ التحقق من القرآن',
    },
    cancel: 'إلغاء',
    cancelTitle: 'إلغاء التفريغ؟',
    cancelBody: 'تعود إليك دقائق التفريغ المحجوزة له.',
    cancelConfirm: 'إلغاء التفريغ',
    keep: 'متابعة التفريغ',
    cancelled: 'أُلغي التفريغ وعادت الدقائق إليك.',
    finishing: 'أوشك على الانتهاء: تُكتب الترجمة الآن، فلا يمكن إلغاؤه.',
    failed: {
      audio_unavailable: 'تعذّر الحصول على صوت هذا المرئي.',
      transcription_failed: 'لم ينجح التفريغ.',
      no_speech: 'لم يُعثر على كلام في هذا المرئي.',
      language_unsupported: 'التفريغ غير متاح باللغة المنطوقة في هذا المرئي.',
      draft_exists: 'توجد ترجمة بهذه اللغة بالفعل.',
      video_gone: 'لم يعد هذا المرئي متاحًا.',
      source_missing: 'النسخة المراد ترجمتها لم تعد موجودة.',
      source_changed: 'تغيّرت النسخة أثناء ترجمتها. ترجمها مرة أخرى.',
      translation_failed: 'لم تنجح الترجمة.',
      failed: 'لم ينجح التفريغ، وأُبلغ فريقنا.',
    },
    refunded: 'أُعيدت إليك {minutes, plural, one {دقيقة تفريغ واحدة} two {دقيقتا تفريغ} few {# دقائق تفريغ} many {# دقيقة تفريغ} other {# دقيقة تفريغ}}.',
    tryAgain: 'حاول مرة أخرى',
    paused: 'التفريغ متوقف حاليًا. حاول لاحقًا.',
    requestFailed: 'تعذّر بدء التفريغ. حاول مرة أخرى.',
    cancelFailed: 'تعذّر إلغاء التفريغ. حاول مرة أخرى.',
  },
  editor: {
    title: 'تعديل ترجمة {language}',
    banner: 'لا يرى المشاهدون هذه النسخة حتى تنشرها.',
    bannerPublished: 'يرى المشاهدون هذه النسخة، وتظهر تعديلاتك بعد نشرها.',
    saved: 'تم الحفظ',
    saving: 'جارٍ الحفظ…',
    unsaved: 'تغييرات غير محفوظة',
    saveFailed: 'تعذّر حفظ تغييراتك.',
    retry: 'حاول مرة أخرى',
    close: 'إغلاق',
    undo: 'تراجع',
    redo: 'إعادة',
    find: 'بحث',
    replaceWith: 'استبدال بـ',
    replaceAll: 'استبدال الكل',
    replaced: 'تم استبدال {count}',
    confirmAll: 'تأكيد كل الاقتراحات ({count})',
    mergeNext: 'دمج مع التالي',
    split: 'تقسيم عند المؤشر',
    deleteCue: 'حذف السطر',
    start: 'البداية',
    end: 'النهاية',
    startEarlier: 'البدء قبل {step} ث',
    startLater: 'البدء بعد {step} ث',
    endEarlier: 'الانتهاء قبل {step} ث',
    endLater: 'الانتهاء بعد {step} ث',
    playFrom: 'تشغيل من {time}',
    cueText: 'نص السطر',
    cueList: 'أسطر الترجمة',
    empty: 'لا تحتوي هذه النسخة على أسطر.',
    publishSaved: 'نشر',
  },
  quran: {
    label: 'قرآن',
    suggested: 'مقترح',
    possible: 'قد يكون قرآنًا',
    confirmed: 'مؤكَّد',
    basmala: 'البسملة',
    accept: 'تأكيد',
    notQuran: 'ليس قرآنًا',
    changeRef: 'موضع آخر',
    applyRef: 'استخدام هذا الموضع',
    cancel: 'إلغاء',
    refLabel: 'السورة والآية',
    refPlaceholder: 'مثل ٣:١٦٦ أو ٣:١٦٦-١٦٧',
    refInvalid: 'أدخل رقم السورة والآية، مثل ٣:١٦٦ أو ٣:١٦٦-١٦٧.',
    refChecking: 'جارٍ التحقق…',
    appearsIn: 'وردت هذه الكلمات أيضًا في {list}',
    checkOnQuranCom: 'التحقق على quran.com',
    officialText: 'النص الرسمي',
    unconfirmedHint: 'حتى تؤكده، يرى المشاهدون الموضع مع رابط quran.com دون النص.',
    textUnavailable: 'النص الرسمي غير متاح الآن، ويرى المشاهدون الموضع.',
    attribution: 'المصدر: مؤسسة القرآن',
    attributionLinkLabel: 'المصدر: مؤسسة القرآن (يفتح في علامة تبويب جديدة)',
    textEdition: 'نص القرآن: الرسم العثماني (حفص)',
    translationEdition: 'الترجمة المعروضة للمشاهدين: {name}',
  },
  translate: {
    action: 'ترجمة',
    title: 'ترجمة النسخة {number}',
    body: 'ترجم هذه النسخة ({language}) آليًا إلى لغات أخرى. كل ترجمة نسخة جديدة تراجعها قبل النشر.',
    languagesLabel: 'اللغات',
    limit: 'يمكن ترجمة هذا المرئي إلى {count, plural, one {لغة واحدة} two {لغتين} few {# لغات} many {# لغة} other {# لغة}} كحد أقصى.',
    languageCap: 'بلغ هذا المرئي الحد الأقصى المسموح به من لغات الترجمة ({max}).',
    languageNotOffered: 'لا تتوفر ترجمة النص إلى {language}.',
    cost: 'تستهلك {minutes, plural, one {دقيقة تفريغ واحدة} two {دقيقتي تفريغ} few {# دقائق تفريغ} many {# دقيقة تفريغ} other {# دقيقة تفريغ}}، والمتبقي لك هذا الشهر {remaining, plural, one {دقيقة واحدة} two {دقيقتان} few {# دقائق} many {# دقيقة} other {# دقيقة}}.',
    costUnlimited: 'تستهلك {minutes, plural, one {دقيقة تفريغ واحدة} two {دقيقتي تفريغ} few {# دقائق تفريغ} many {# دقيقة تفريغ} other {# دقيقة تفريغ}} (بلا حد شهري).',
    costOver: 'تستهلك {minutes, plural, one {دقيقة تفريغ واحدة} two {دقيقتي تفريغ} few {# دقائق تفريغ} many {# دقيقة تفريغ} other {# دقيقة تفريغ}}، والمتبقي لك {remaining, plural, one {دقيقة واحدة} two {دقيقتان} few {# دقائق} many {# دقيقة} other {# دقيقة}}. ويُخصم الفرق، وهو {over, plural, one {دقيقة واحدة} two {دقيقتان} few {# دقائق} many {# دقيقة} other {# دقيقة}}، من الشهر القادم.',
    quranNote: 'لا يُترجَم القرآن آليًا أبدًا: تظهر الآيات المؤكدة بالترجمة التي اختارتها قناتك مع اسمها.',
    confirm: 'ترجمة',
    cancel: 'إلغاء',
    confirmTitle: 'ترجمة هذه النسخة؟',
    started: 'بدأت الترجمة. تجد نسخة جديدة لكل لغة أدناه.',
    cancelled: 'أُلغيت الترجمة وعادت الدقائق إليك.',
    requestFailed: 'تعذّر بدء الترجمة. حاول مرة أخرى.',
    notReady: 'مدة هذا المرئي غير معروفة بعد. حاول مجددًا بعد انتهاء معالجته.',
    noMinutes: 'ليست لديك دقائق ترجمة كافية للترجمة.',
    review: 'ترجمة آلية: راجعها قبل النشر.',
    cueNeedsReview: 'الترجمة بحاجة إلى مراجعة',
    markReviewed: 'تمت المراجعة',
    oneLineNeedsReview: 'سطر واحد بحاجة إلى مراجعة',
    linesNeedReview: '{count, plural, one {سطر واحد} two {سطران} few {# أسطر} many {# سطرًا} other {# سطر}} بحاجة إلى مراجعة',
    cancelTitle: 'إلغاء الترجمة؟',
    cancelBody: 'تعود إليك دقائق التفريغ المحجوزة لها.',
    cancelConfirm: 'إلغاء الترجمة',
    keep: 'متابعة الترجمة',
  },
  inline: {
    working: 'جارٍ الترجمة…',
    hint: 'ترجمة آلية: راجعها قبل الحفظ.',
    replaceTitle: 'استبدال نصك؟',
    replaceBody: 'في حقل {language} نص بالفعل. هل تستبدله بالترجمة؟',
    replace: 'استبدال',
    keep: 'الإبقاء على نصي',
    budget: 'تعذّرت الترجمة الآن. حاول لاحقًا.',
    failed: 'تعذّرت الترجمة. حاول مرة أخرى.',
    quranKept: 'بقي القرآن بين {…} كما كُتب.',
  },
  tracks: {
    actionFailed: 'تعذّر إتمام ذلك. حاول مرة أخرى.',
  },
  pending: {
    title: 'ترجمة مستوردة ({language}) تختلف عن ترجمتك',
    body: 'ما زال المشاهدون يرون ترجمتك الحالية. استخدم الملف المستورد بدلًا منها، أو أبقِ ما لديك.',
    details: 'استُوردت في {date}، {count, plural, one {سطر واحد} two {سطران} few {# أسطر} many {# سطرًا} other {# سطر}}',
    use: 'استخدام المستوردة',
    keep: 'إبقاء الحالية',
    download: 'تنزيل المستوردة',
    useTitle: 'استخدام الترجمة المستوردة ({language})؟',
    useBody: 'سيرى المشاهدون الملف المستورد. وتبقى ترجمتك الحالية ({language}) نسخةً يمكنك نشرها مجددًا.',
    keepTitle: 'تجاهل الترجمة المستوردة؟',
    keepBody: 'تبقى ترجمتك الحالية ({language}) ويُحذف الملف المستورد.',
  },
  viewer: {
    autoTranslated: 'ترجمة آلية',
    autoGenerated: 'تفريغ آلي',
    translatedTitle: 'مترجم آليًا',
    showOriginal: 'عرض الأصل',
    showTranslation: 'عرض الترجمة',
  },
  channelSettings: {
    title: 'الترجمة',
    hint: 'كيف تظهر ترجمات مرئياتك للمشاهدين.',
    quranTitle: 'ترجمة القرآن',
    quranHint: 'في مسارات الترجمة الآلية، تظهر الآيات المؤكدة بترجمة Quran Foundation هذه مع اسمها. المسارات العربية تعرض النص العربي.',
    language: 'اللغة',
    edition: 'الترجمة',
    sourceChannel: 'اختيارك',
    sourcePlatform: 'الافتراضي للموقع',
    sourceDefault: 'الافتراضية',
    save: 'حفظ',
    reset: 'استخدام الافتراضية',
    saved: 'تم الحفظ.',
    failed: 'تعذّر الحفظ. حاول مرة أخرى.',
    unavailable: 'تعذّر تحميل ترجمات القرآن الآن. حاول لاحقًا.',
    addLanguage: 'إضافة لغة',
    viewerTitles: 'السماح للمشاهدين برؤية عناوين مترجمة آليًا',
    viewerTitlesHint: 'إن لم يكن للمرئي عنوان بلغة المشاهد، فقد يرى ترجمة آلية موسومة مع «عرض الأصل».',
  },
};
