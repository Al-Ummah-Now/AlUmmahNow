/**
 * Arabic Translations for Video Player
 *
 * Complete set of Arabic UI strings for the video player.
 * Supports RTL (right-to-left) text direction.
 */

import type { VideoPlayerTranslations } from '../types';

export const AR_TRANSLATIONS: VideoPlayerTranslations = {
  player: {
    loading: 'جاري تحميل مشغّل المرئيات...',
    ready: 'تم تحميل مشغّل المرئيات وهو جاهز',
    buffering: 'جاري التحميل...',
    error: 'خطأ في تحميل المرئي',
  },

  gestures: {
    hint: 'انقر مرتين على أحد الجانبين للتقديم أو الترجيع ١٠ ثوانٍ. اسحب لأعلى أو لأسفل لتغيير مستوى الصوت.',
    dismiss: 'إغلاق',
  },

  accessibility: {
    videoPlayer: 'مشغّل المرئيات',
    playButton: 'تشغيل المرئي',
    pauseButton: 'إيقاف المرئي مؤقتًا',
    muteButton: 'كتم الصوت',
    unmuteButton: 'إلغاء كتم الصوت',
    fullscreenButton: 'وضع ملء الشاشة',
    exitFullscreenButton: 'الخروج من ملء الشاشة',
    volumeSlider: 'التحكم بالصوت',
    progressBar: 'تقدم المرئي',
    seekSlider: 'البحث في المرئي',
    currentTime: 'الوقت الحالي',
    duration: 'المدة الإجمالية',
    qualityButton: 'جودة المرئي',
    keyboardHelpButton: 'عرض اختصارات لوحة المفاتيح',
    keyboardHelpButtonTitle: 'اختصارات لوحة المفاتيح (?)',
    announcements: {
      playing: 'يتم التشغيل',
      paused: 'متوقف مؤقتًا',
      muted: 'الصوت مكتوم',
      volume: 'مستوى الصوت {volume}٪',
      fullscreenOn: 'وضع ملء الشاشة',
      fullscreenOff: 'خروج من ملء الشاشة',
      playbackError: 'حدث خطأ في تشغيل المرئي',
      buffering: 'جارٍ التحميل...',
      readyToPlay: 'جاهز للتشغيل',
    },
  },

  errors: {
    title: {
      network: 'خطأ في الشبكة',
      format: 'خطأ في التنسيق',
      playback: 'خطأ في التشغيل',
      timeout: 'انتهت مهلة الاتصال',
      unknown: 'خطأ غير معروف',
    },

    description: {
      network:
        'تعذر تحميل المرئي. يرجى التحقق من اتصالك بالإنترنت والمحاولة مرة أخرى.',
      format:
        'تنسيق هذا المرئي غير مدعوم في متصفحك. حاول استخدام متصفح مختلف أو تحديث المتصفح الحالي.',
      playback:
        'حدث خطأ أثناء تشغيل المرئي. يرجى محاولة إعادة تحميل المرئي.',
      timeout:
        'استغرق تحميل المرئي وقتًا طويلًا. يرجى التحقق من اتصالك والمحاولة مرة أخرى.',
      unknown:
        'حدث خطأ غير متوقع أثناء تشغيل المرئي. يرجى المحاولة مرة أخرى.',
    },

    retryButton: 'حاول مرة أخرى',

    fallbackButton: {
      network: 'إعادة تحميل المرئي',
      format: 'جرب متصفح مختلف',
      playback: 'إعادة تحميل المرئي',
      timeout: 'إعادة تحميل المرئي',
      unknown: 'إعادة تحميل الصفحة',
    },

    details: {
      network:
        'لم يتم تحميل المرئي بسبب مشكلة في الشبكة. قد يكون السبب:\n\n• ضعف اتصال الإنترنت\n• الخادم غير متاح مؤقتًا\n• ملف المرئي غير قابل للوصول\n\nحاول تحديث الصفحة أو تحقق من إعدادات الشبكة.',
      format:
        'متصفحك لا يدعم تنسيق هذا المرئي. الحلول الممكنة:\n\n• استخدم متصفح حديث (Chrome، Firefox، Safari، Edge)\n• حدّث متصفحك الحالي إلى أحدث إصدار\n• جرب إعداد جودة مرئي مختلفة\n\nالتنسيقات المدعومة: MP4 (H.264)، WebM (VP8/VP9)',
      playback:
        'حدث خطأ أثناء تشغيل المرئي. قد يكون السبب:\n\n• بيانات المرئي تالفة\n• انقطاع في التشغيل\n• مشاكل في تسريع الأجهزة\n\nحاول تعطيل تسريع الأجهزة في إعدادات المتصفح.',
      timeout:
        'استغرق تحميل المرئي وقتًا طويلًا. قد يكون السبب:\n\n• اتصال إنترنت بطيء\n• حجم ملف المرئي كبير\n• تأخر في استجابة الخادم\n\nجرب استخدام إعداد جودة أقل أو تحقق من سرعة الإنترنت.',
      unknown:
        'حدث خطأ غير متوقع. قد يكون السبب:\n\n• مشكلة مؤقتة في المتصفح\n• ذاكرة التخزين المؤقت تالفة\n• تعارض في إضافات المتصفح\n\nحاول مسح ذاكرة التخزين المؤقت، أو تعطيل الإضافات، أو استخدام متصفح آخر.',
    },

    detailLabels: {
      type: 'النوع:',
      message: 'الرسالة:',
      code: 'الكود:',
      time: 'الوقت:',
      severity: 'الخطورة:',
      detailsTitle: 'تفاصيل الخطأ',
    },
  },

  controls: {
    play: 'تشغيل',
    pause: 'إيقاف مؤقت',
    mute: 'كتم الصوت',
    unmute: 'إلغاء الكتم',
    fullscreen: 'ملء الشاشة',
    exitFullscreen: 'الخروج من ملء الشاشة',
    pictureInPicture: 'صورة داخل صورة',
    exitPictureInPicture: 'الخروج من صورة داخل صورة',
    pipNotAvailable: 'صورة داخل صورة غير متاحة',
    pipNotSupported: 'صورة داخل صورة غير مدعومة',
    settings: 'الإعدادات',
    captions: 'الترجمة',
    quality: 'الجودة',
    speed: 'السرعة',
    volume: 'الصوت',
  },

  chrome: {
    next: 'المرئي التالي',
    theatre: 'وضع المسرح',
    exitTheatre: 'الخروج من وضع المسرح',
    off: 'إيقاف',
    back: 'رجوع',
    audioTrack: 'المسار الصوتي',
    audioKinds: { original: 'الأصلي', dub: 'مدبلج', commentary: 'تعليق', description: 'وصف صوتي' },
    shortcuts: 'اختصارات لوحة المفاتيح',
    captionStyle: 'نمط الترجمة',
    captionFonts: {
      label: 'الخط',
      usual: 'الخط المعتاد',
      vowelMarks: 'بالتشكيل',
      vowelMarksHint: 'للترجمة العربية. تُضاف الحركات تلقائيًا وقد يقع فيها خطأ.',
    },
    captionStyleDialog: {
      preview: 'مثال للترجمة',
      sample: { en: 'Welcome', ar: 'أهلا بكم' },
      letters: 'أب',
      letter: 'أ',
      look: 'الشكل',
      looks: { usual: 'المعتاد', contrast: 'تباين عالٍ', soft: 'خلفية خفيفة', clear: 'بدون خلفية' },
      size: 'الحجم',
      smaller: 'تصغير الترجمة',
      larger: 'تكبير الترجمة',
      font: 'الخط',
      fonts: {
        proportionalSansSerif: 'المعتاد',
        'vowel-marks': 'بالتشكيل',
        proportionalSerif: 'كلاسيكي',
        monospaceSansSerif: 'متساوي الحروف',
        monospaceSerif: 'آلة كاتبة',
        casual: 'عفوي',
        script: 'خط اليد',
        'small-caps': 'أحرف لاتينية كبيرة',
      },
      more: 'خيارات أخرى',
      textColor: 'لون النص',
      colors: { white: 'أبيض', yellow: 'أصفر', cyan: 'سماوي', green: 'أخضر', magenta: 'وردي', red: 'أحمر', blue: 'أزرق', black: 'أسود' },
      textStrength: 'وضوح النص',
      opacities: { '0': 'بدون', '0.5': 'شبه شفاف', '1': 'كامل' },
      edge: 'حواف النص',
      edges: { none: 'بدون', uniform: 'محدّد', dropshadow: 'بظل', raised: 'بارز', depressed: 'غائر' },
      background: 'الخلفية',
      backgroundColor: 'لون الخلفية',
      band: 'الشريط',
      bandHint: 'شريط بعرض المرئي خلف الترجمة كلها.',
      bandColor: 'لون الشريط',
      reset: 'إعادة الضبط',
      done: 'تم',
    },
    downloadCaptions: 'تنزيل الترجمة',
    live: 'مباشر',
    goToLive: 'الانتقال إلى البث المباشر',
    behind: 'متأخر {time}',
    upNext: 'التالي',
    playNow: 'شغّل الآن',
    watchAgain: 'شاهد مرة أخرى',
    cancel: 'إلغاء',
    autoAdvance: 'المرئي التالي بعد {seconds, plural, one {ثانية واحدة} two {ثانيتين} few {# ثوانٍ} many {# ثانية} other {# ثانية}}',
    playTitle: 'شغّل {title}',
    closeMiniPlayer: 'إغلاق المشغّل المصغّر',
    backToVideo: 'العودة إلى المرئي',
    reportProblem: 'الإبلاغ عن مشكلة',
    seekValue: '{current} من {total}',
    tapToUnmute: 'اضغط لتشغيل الصوت',
    autoplayNext: 'التشغيل التلقائي للتالي',
    autoplay: 'التشغيل التلقائي',
    autoplayOn: 'التشغيل التلقائي مفعّل',
    autoplayOff: 'التشغيل التلقائي متوقف',
    moreVideos: 'مرئيات أخرى',
    replayPlaylist: 'إعادة تشغيل القائمة',
  },

  quality: {
    auto: 'تلقائي',
    height: '{n} بكسل',
    autoHeight: 'تلقائي، {n} بكسل',
    high: 'عالية',
    medium: 'متوسطة',
    low: 'منخفضة',
    labels: {
      '2160p': '4K (2160p)',
      '1080p': 'عالية الدقة الكاملة (1080p)',
      '720p': 'عالية الدقة (720p)',
      '480p': 'دقة قياسية (480p)',
      '360p': 'منخفضة (360p)',
      '240p': 'منخفضة جدًا (240p)',
    },
  },

  speed: {
    normal: 'عادي',
    labels: {
      '0.25': '٠.٢٥×',
      '0.5': '٠.٥×',
      '0.75': '٠.٧٥×',
      '1': 'عادي',
      '1.25': '١.٢٥×',
      '1.5': '١.٥×',
      '1.75': '١.٧٥×',
      '2': '٢×',
    },
  },

  time: {
    hours: 'ساعات',
    minutes: 'دقائق',
    seconds: 'ثواني',
    live: 'مباشر',
    elapsed: 'منقضي',
    remaining: 'متبقي',
  },

  keyboard: {
    title: 'اختصارات لوحة المفاتيح',
    description: 'تحكم في مشغّل المرئيات باستخدام لوحة المفاتيح',
    sections: {
      playback: 'التشغيل',
      seeking: 'التنقل',
      volume: 'الصوت',
      display: 'العرض',
      speed: 'السرعة',
      navigation: 'التنقل بين عناصر التحكم',
    },
    shortcuts: {
      playPause: {
        keys: 'مسافة، K',
        description: 'تشغيل/إيقاف مؤقت',
      },
      rewind5: {
        keys: '←',
        description: 'الرجوع ٥ ثوانٍ',
      },
      rewind10: {
        keys: 'J',
        description: 'الرجوع ١٠ ثوانٍ',
      },
      forward5: {
        keys: '→',
        description: 'التقديم ٥ ثوانٍ',
      },
      forward10: {
        keys: 'L',
        description: 'التقديم ١٠ ثوانٍ',
      },
      volumeUp: {
        keys: '↑',
        description: 'زيادة الصوت',
      },
      volumeDown: {
        keys: '↓',
        description: 'خفض الصوت',
      },
      mute: {
        keys: 'M',
        description: 'كتم/إلغاء الكتم',
      },
      fullscreen: {
        keys: 'F',
        description: 'تبديل ملء الشاشة',
      },
      pip: {
        keys: 'P',
        description: 'صورة داخل صورة',
      },
      speedDecrease: {
        keys: '<',
        description: 'تقليل السرعة',
      },
      speedIncrease: {
        keys: '>',
        description: 'زيادة السرعة',
      },
      seekPercent: {
        keys: '٠-٩',
        description: 'الانتقال إلى ٠٪-٩٠٪',
      },
      help: {
        keys: '?',
        description: 'عرض قائمة الاختصارات هذه',
      },
      tabNavigation: {
        keys: 'Tab، Shift+Tab',
        description: 'التنقل بين عناصر تحكم المشغل',
      },
      activate: {
        keys: 'Enter، مسافة',
        description: 'تفعيل عنصر التحكم المحدد',
      },
      closeDialog: {
        keys: 'Esc',
        description: 'إغلاق القوائم والنوافذ',
      },
      captions: {
        keys: 'C',
        description: 'تشغيل الترجمة أو إيقافها',
      },
      theatre: {
        keys: 'T',
        description: 'وضع المسرح',
      },
      next: {
        keys: 'N',
        description: 'المرئي التالي',
      },
    },
    closeButton: 'إغلاق',
  },

  resume: {
    startOverButton: 'البدء من البداية',
    resumingAt: 'الاستئناف من {time}',
    resumeAtButton: 'المتابعة من {time}',
  },

  pluralization: {
    videos: {
      zero: 'لا توجد مرئيات',
      one: 'مرئي واحد',
      two: 'مرئيان',
      few: '{{count}} مرئيات',
      many: '{{count}} مرئيًا',
      other: '{{count}} مرئي',
    },
    comments: {
      zero: 'لا توجد تعليقات',
      one: 'تعليق واحد',
      two: 'تعليقان',
      few: '{{count}} تعليقات',
      many: '{{count}} تعليقًا',
      other: '{{count}} تعليق',
    },
    views: {
      zero: 'لا توجد مشاهدات',
      one: 'مشاهدة واحدة',
      two: 'مشاهدتان',
      few: '{{count}} مشاهدات',
      many: '{{count}} مشاهدة',
      other: '{{count}} مشاهدة',
    },
    hours: { one: 'ساعة واحدة', two: 'ساعتان', few: '{{count}} ساعات', many: '{{count}} ساعة', other: '{{count}} ساعة' },
    minutes: { one: 'دقيقة واحدة', two: 'دقيقتان', few: '{{count}} دقائق', many: '{{count}} دقيقة', other: '{{count}} دقيقة' },
    seconds: { one: 'ثانية واحدة', two: 'ثانيتان', few: '{{count}} ثوانٍ', many: '{{count}} ثانية', other: '{{count}} ثانية' },
  },
};
