import type { ReleaseProduct } from './release-notes-source';

export type ReleaseCopy = Pick<ReleaseProduct, 'summary' | 'highlights'>;

export const archived: Readonly<Record<string, Partial<Record<'site' | 'admin', ReleaseCopy>>>> = {
  "v2026.12.12.5": {
    "admin": {
      "summary": {
        "en": "Review duplicate videos side by side and recover videos from the trash in Videos Admin.",
        "ar": "يمكنك مقارنة المرئيات المكررة جنبًا إلى جنب واستعادة المرئيات من المهملات في لوحة الإدارة."
      },
      "highlights": [
        {
          "en": "Comparison details help you decide which copy to keep.",
          "ar": "تساعدك تفاصيل المقارنة على اختيار النسخة التي تريد الاحتفاظ بها.",
          "kind": "improved"
        },
        {
          "en": "Restore a removed video from the trash if it was the copy you meant to keep.",
          "ar": "يمكن استعادة المرئي المحذوف من المهملات إذا كان هو النسخة التي أردت الاحتفاظ بها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.12.4": {
    "site": {
      "summary": {
        "en": "Studio helps you review duplicate videos and clean up repeated playlist entries without losing track of the originals.",
        "ar": "يساعدك الاستوديو على مراجعة المرئيات المكررة وتنظيف قوائم التشغيل مع معرفة النسخ الأصلية."
      },
      "highlights": [
        {
          "en": "Review matching videos in groups before deciding what to remove.",
          "ar": "راجع المرئيات المتطابقة في مجموعات قبل اختيار ما تريد إزالته.",
          "kind": "improved"
        },
        {
          "en": "Remove repeated entries from a playlist without removing the original video.",
          "ar": "أزِل الإدخالات المكررة من القائمة مع إبقاء المرئي الأصلي.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Videos Admin can review duplicate matches and recover removed copies.",
        "ar": "يمكنك مراجعة المرئيات المتطابقة واستعادة النسخ المحذوفة من لوحة الإدارة."
      },
      "highlights": [
        {
          "en": "Videos Admin can review duplicate matches and recover removed copies.",
          "ar": "يمكنك مراجعة المرئيات المتطابقة واستعادة النسخ المحذوفة من لوحة الإدارة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.12.3": {
    "site": {
      "summary": {
        "en": "The Studio editor can now play footage you have permission to use.",
        "ar": "يشغّل محرر الاستوديو الآن المقاطع التي لديك إذن باستخدامها."
      },
      "highlights": [
        {
          "en": "The Studio editor can now play footage you have permission to use.",
          "ar": "يشغّل محرر الاستوديو الآن المقاطع التي لديك إذن باستخدامها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.12.2": {
    "site": {
      "summary": {
        "en": "Help, channel and watch pages open faster on a first visit. Blank lines in caption files no longer stop an upload.",
        "ar": "تفتح صفحات المساعدة والقنوات والمشاهدة بسرعة أكبر عند أول زيارة. ولم تعد الأسطر الفارغة في ملفات الترجمة توقف رفعها."
      },
      "highlights": [
        {
          "en": "Caption files can contain blank spacer lines.",
          "ar": "يمكن أن تتضمن ملفات الترجمة أسطرًا فارغة للفصل.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Help content is checked against the published Help manifest.",
        "ar": "تُراجع مواد المساعدة بناءً على قائمة المواد المنشورة."
      },
      "highlights": [
        {
          "en": "Help content is checked against the published Help manifest.",
          "ar": "تُراجع مواد المساعدة بناءً على قائمة المواد المنشورة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.12": {
    "site": {
      "summary": {
        "en": "An import can finish even if captions in one language fail. Studio and the import service now read subtitle files the same way.",
        "ar": "يمكن أن يكتمل الاستيراد حتى إذا تعذّر جلب الترجمة بإحدى اللغات. ويقرأ الاستوديو وخدمة الاستيراد ملفات الترجمة بالطريقة نفسها الآن."
      },
      "highlights": [
        {
          "en": "Imports wait for available YouTube captions before closing.",
          "ar": "ينتظر الاستيراد الترجمات المتاحة من يوتيوب قبل أن ينتهي.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "An import can finish even if captions in one language fail. Studio and the import service now read subtitle files the same way.",
        "ar": "يمكن أن يكتمل الاستيراد حتى إذا تعذّر جلب الترجمة بإحدى اللغات. ويقرأ الاستوديو وخدمة الاستيراد ملفات الترجمة بالطريقة نفسها الآن."
      },
      "highlights": [
        {
          "en": "Imports wait for available YouTube captions before closing.",
          "ar": "ينتظر الاستيراد الترجمات المتاحة من يوتيوب قبل أن ينتهي.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.11.2": {
    "site": {
      "summary": {
        "en": "Featured picks respect the channel you act as, and reading notifications keeps the bell count in sync.",
        "ar": "تراعي الاختيارات المميزة القناة التي تستخدمها، ويظل عدد الإشعارات في الجرس متوافقًا مع ما قرأته."
      },
      "highlights": [
        {
          "en": "The bell count updates when you mark notifications as read.",
          "ar": "يتحدّث العدد على الجرس عند تعليم الإشعارات كمقروءة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Import Tools explains why an attached caption file or thumbnail was refused.",
        "ar": "توضح أدوات الاستيراد سبب رفض ملف ترجمة أو صورة مصغرة مرفقة."
      },
      "highlights": [
        {
          "en": "Import Tools explains why an attached caption file or thumbnail was refused.",
          "ar": "توضح أدوات الاستيراد سبب رفض ملف ترجمة أو صورة مصغرة مرفقة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.10.2": {
    "admin": {
      "summary": {
        "en": "You can rebuild all indexes from Errors and find explanations next to settings and actions throughout Videos Admin.",
        "ar": "يمكنك إعادة بناء جميع الفهارس من صفحة الأخطاء وقراءة شرح الإعدادات والإجراءات داخل لوحة الإدارة."
      },
      "highlights": [
        {
          "en": "Alert recipients and spending limits can be managed in Settings.",
          "ar": "يمكن إدارة مستلمي التنبيهات وحدود الإنفاق من الإعدادات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.07.5": {
    "site": {
      "summary": {
        "en": "Account pages reuse one profile lookup, and personal data exports look up records directly.",
        "ar": "تعيد صفحات الحساب استخدام نتيجة جلب الملف الشخصي، وتصل خدمة تصدير البيانات الشخصية إلى السجلات مباشرة."
      },
      "highlights": [
        {
          "en": "Account pages reuse one profile lookup, and personal data exports look up records directly.",
          "ar": "تعيد صفحات الحساب استخدام نتيجة جلب الملف الشخصي، وتصل خدمة تصدير البيانات الشخصية إلى السجلات مباشرة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.07.3": {
    "site": {
      "summary": {
        "en": "Updates to a video use the shared live connection, cutting unnecessary connections while you browse.",
        "ar": "تصل تحديثات المرئي عبر الاتصال المباشر المشترك، مما يقلل الاتصالات أثناء التصفح."
      },
      "highlights": [
        {
          "en": "Updates to a video use the shared live connection, cutting unnecessary connections while you browse.",
          "ar": "تصل تحديثات المرئي عبر الاتصال المباشر المشترك، مما يقلل الاتصالات أثناء التصفح.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Sensitive moderation actions ask staff to verify their identity again. Status webhooks can be restored after removal.",
        "ar": "تطلب إجراءات المراجعة الحساسة من المشرف تأكيد هويته مجددًا. ويمكن استعادة روابط إشعارات الحالة بعد حذفها."
      },
      "highlights": [
        {
          "en": "Sensitive moderation actions ask staff to verify their identity again. Status webhooks can be restored after removal.",
          "ar": "تطلب إجراءات المراجعة الحساسة من المشرف تأكيد هويته مجددًا. ويمكن استعادة روابط إشعارات الحالة بعد حذفها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.07.2": {
    "site": {
      "summary": {
        "en": "Streaming uses three quality levels and a shared audio track.",
        "ar": "يستخدم البث ثلاثة مستويات للجودة ومسارًا صوتيًا مشتركًا."
      },
      "highlights": [
        {
          "en": "Streaming uses three quality levels and a shared audio track.",
          "ar": "يستخدم البث ثلاثة مستويات للجودة ومسارًا صوتيًا مشتركًا.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Settings include inline help, with a guide and explanations for platform credentials.",
        "ar": "تتضمن الإعدادات شرحًا بجانب الحقول ودليلًا وتوضيحات لبيانات اعتماد المنصة."
      },
      "highlights": [
        {
          "en": "Settings include inline help, with a guide and explanations for platform credentials.",
          "ar": "تتضمن الإعدادات شرحًا بجانب الحقول ودليلًا وتوضيحات لبيانات اعتماد المنصة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.07": {
    "site": {
      "summary": {
        "en": "Studio downloads for Windows and Linux use addresses on our own domain.",
        "ar": "تُنزّل إصدارات الاستوديو لويندوز ولينكس من عناوين على نطاقنا."
      },
      "highlights": [
        {
          "en": "Studio downloads for Windows and Linux use addresses on our own domain.",
          "ar": "تُنزّل إصدارات الاستوديو لويندوز ولينكس من عناوين على نطاقنا.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Filter cost trends and their drivers by environment.",
        "ar": "يمكنك تصفية اتجاهات التكلفة وأسبابها بحسب البيئة."
      },
      "highlights": [
        {
          "en": "Filter cost trends and their drivers by environment.",
          "ar": "يمكنك تصفية اتجاهات التكلفة وأسبابها بحسب البيئة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.06.4": {
    "site": {
      "summary": {
        "en": "Creators can arrange their channel home page in Studio, and visitors see the published layout. Scholar sites can carry the channel design.",
        "ar": "يمكن للمنشئين ترتيب الصفحة الرئيسية لقنواتهم في الاستوديو، ويظهر للزوار التنسيق المنشور. ويمكن لمواقع العلماء استخدام تصميم القناة."
      },
      "highlights": [
        {
          "en": "Preview and arrange the sections of the channel home page in Studio.",
          "ar": "عاين أقسام الصفحة الرئيسية للقناة ورتّبها في الاستوديو.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.06.3": {
    "site": {
      "summary": {
        "en": "Publish a channel theme with your choice of colors, fonts and display modes. The published design carries through to embeds and share cards.",
        "ar": "يمكنك نشر مظهر للقناة بألوان وخطوط وأوضاع عرض تختارها. ويظهر التصميم المنشور في التضمينات وبطاقات المشاركة."
      },
      "highlights": [
        {
          "en": "Publish a channel theme with your choice of colors, fonts and display modes. The published design carries through to embeds and share cards.",
          "ar": "يمكنك نشر مظهر للقناة بألوان وخطوط وأوضاع عرض تختارها. ويظهر التصميم المنشور في التضمينات وبطاقات المشاركة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Reset a channel design with an audit record, and manage caption languages, sources and budgets in one place.",
        "ar": "يمكن إعادة تصميم القناة إلى المظهر الافتراضي مع تسجيل الإجراء، وإدارة لغات الترجمة ومصادرها وميزانيتها في مكان واحد."
      },
      "highlights": [
        {
          "en": "Open waiting or failed caption jobs from caption settings.",
          "ar": "افتح مهام الترجمة المنتظرة أو المتعثرة من إعدادات الترجمة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.06.2": {
    "site": {
      "summary": {
        "en": "Save a channel design as a draft, publish it when ready and restore an earlier version when needed.",
        "ar": "احفظ تصميم القناة مسودة، وانشره عند اكتماله، واستعد إصدارًا سابقًا عند الحاجة."
      },
      "highlights": [
        {
          "en": "Save a channel design as a draft, publish it when ready and restore an earlier version when needed.",
          "ar": "احفظ تصميم القناة مسودة، وانشره عند اكتماله، واستعد إصدارًا سابقًا عند الحاجة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "See spending for each caption job, and use the cost ledger to see where reported charges come from.",
        "ar": "اطّلع على إنفاق كل مهمة ترجمة، واستخدم سجل التكاليف لمعرفة مصدر الرسوم المعروضة."
      },
      "highlights": [
        {
          "en": "See spending for each caption job, and use the cost ledger to see where reported charges come from.",
          "ar": "اطّلع على إنفاق كل مهمة ترجمة، واستخدم سجل التكاليف لمعرفة مصدر الرسوم المعروضة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.04.2": {
    "admin": {
      "summary": {
        "en": "Status checks pause while the Admin tab is hidden, reducing background requests.",
        "ar": "تتوقف عمليات التحقق من الحالة عندما يكون تبويب الإدارة مخفيًا، مما يقلل الطلبات في الخلفية."
      },
      "highlights": [
        {
          "en": "Status checks pause while the Admin tab is hidden, reducing background requests.",
          "ar": "تتوقف عمليات التحقق من الحالة عندما يكون تبويب الإدارة مخفيًا، مما يقلل الطلبات في الخلفية.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.04": {
    "site": {
      "summary": {
        "en": "Edit and publish timelines and titles in Studio on the web, and manage shared files and brand assets there.",
        "ar": "يمكنك تحرير المخططات الزمنية والعناوين ونشرها في الاستوديو على الموقع، وإدارة الملفات المشتركة ومواد الهوية فيه."
      },
      "highlights": [
        {
          "en": "Edit and publish timelines and titles in Studio on the web, and manage shared files and brand assets there.",
          "ar": "يمكنك تحرير المخططات الزمنية والعناوين ونشرها في الاستوديو على الموقع، وإدارة الملفات المشتركة ومواد الهوية فيه.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Manage agent access from creator tiers and user pages, and review agents in Operations.",
        "ar": "يمكنك إدارة صلاحيات الوكلاء من مستويات المنشئين وصفحات المستخدمين ومراجعتهم في صفحة العمليات."
      },
      "highlights": [
        {
          "en": "Manage agent access from creator tiers and user pages, and review agents in Operations.",
          "ar": "يمكنك إدارة صلاحيات الوكلاء من مستويات المنشئين وصفحات المستخدمين ومراجعتهم في صفحة العمليات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.01.7": {
    "admin": {
      "summary": {
        "en": "Processing describes each job in plain language and points to the next action.",
        "ar": "تشرح صفحة المعالجة حالة كل مهمة بكلمات واضحة وتعرض الإجراء التالي."
      },
      "highlights": [
        {
          "en": "Processing describes each job in plain language and points to the next action.",
          "ar": "تشرح صفحة المعالجة حالة كل مهمة بكلمات واضحة وتعرض الإجراء التالي.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.01.6": {
    "admin": {
      "summary": {
        "en": "Admin navigation groups related pages, and you can retry failed jobs together.",
        "ar": "تجمع قائمة الإدارة الصفحات ذات الصلة، ويمكنك إعادة محاولة المهام الفاشلة دفعة واحدة."
      },
      "highlights": [
        {
          "en": "Admin navigation groups related pages, and you can retry failed jobs together.",
          "ar": "تجمع قائمة الإدارة الصفحات ذات الصلة، ويمكنك إعادة محاولة المهام الفاشلة دفعة واحدة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.01.5": {
    "admin": {
      "summary": {
        "en": "Media diagnostics shows the stored processing state next to the job for each video.",
        "ar": "تعرض أدوات تشخيص الوسائط حالة المعالجة المحفوظة بجانب مهمة كل مرئي."
      },
      "highlights": [
        {
          "en": "Media diagnostics shows the stored processing state next to the job for each video.",
          "ar": "تعرض أدوات تشخيص الوسائط حالة المعالجة المحفوظة بجانب مهمة كل مرئي.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.01.3": {
    "site": {
      "summary": {
        "en": "Background jobs in the queue are forwarded to the new environment during a rollout.",
        "ar": "تُنقل مهام الخلفية المنتظرة إلى البيئة الجديدة أثناء الانتقال."
      },
      "highlights": [
        {
          "en": "Background jobs in the queue are forwarded to the new environment during a rollout.",
          "ar": "تُنقل مهام الخلفية المنتظرة إلى البيئة الجديدة أثناء الانتقال.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Background jobs in the queue are forwarded to the new environment during a rollout.",
        "ar": "تُنقل مهام الخلفية المنتظرة إلى البيئة الجديدة أثناء الانتقال."
      },
      "highlights": [
        {
          "en": "Background jobs in the queue are forwarded to the new environment during a rollout.",
          "ar": "تُنقل مهام الخلفية المنتظرة إلى البيئة الجديدة أثناء الانتقال.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.01.2": {
    "admin": {
      "summary": {
        "en": "Delivery, Operations, Costs and Newsletter use tabs to make long pages easier to navigate.",
        "ar": "تستخدم صفحات التسليم والعمليات والتكاليف والنشرة تبويبات تسهّل التنقل بين أقسامها."
      },
      "highlights": [
        {
          "en": "Delivery, Operations, Costs and Newsletter use tabs to make long pages easier to navigate.",
          "ar": "تستخدم صفحات التسليم والعمليات والتكاليف والنشرة تبويبات تسهّل التنقل بين أقسامها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.12.01": {
    "site": {
      "summary": {
        "en": "Choose a thumbnail for videos stored on the platform’s own storage.",
        "ar": "يمكنك اختيار صورة مصغرة للمرئيات المحفوظة في مساحة تخزين المنصة."
      },
      "highlights": [
        {
          "en": "Choose a thumbnail for videos stored on the platform’s own storage.",
          "ar": "يمكنك اختيار صورة مصغرة للمرئيات المحفوظة في مساحة تخزين المنصة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.30.5": {
    "site": {
      "summary": {
        "en": "Imported video processing can recover from interrupted conversions and retry the work.",
        "ar": "يمكن استئناف معالجة المرئيات المستوردة بعد انقطاع التحويل وإعادة محاولة المهمة."
      },
      "highlights": [
        {
          "en": "Imported video processing can recover from interrupted conversions and retry the work.",
          "ar": "يمكن استئناف معالجة المرئيات المستوردة بعد انقطاع التحويل وإعادة محاولة المهمة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Imported video processing can recover from interrupted conversions and retry the work.",
        "ar": "يمكن استئناف معالجة المرئيات المستوردة بعد انقطاع التحويل وإعادة محاولة المهمة."
      },
      "highlights": [
        {
          "en": "Imported video processing can recover from interrupted conversions and retry the work.",
          "ar": "يمكن استئناف معالجة المرئيات المستوردة بعد انقطاع التحويل وإعادة محاولة المهمة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.30.4": {
    "site": {
      "summary": {
        "en": "Studio shows suggested titles from captions alongside its usual editing controls.",
        "ar": "يعرض الاستوديو اقتراحات لعناوين مستمدة من الترجمة بجانب أدوات التحرير المعتادة."
      },
      "highlights": [
        {
          "en": "Studio shows suggested titles from captions alongside its usual editing controls.",
          "ar": "يعرض الاستوديو اقتراحات لعناوين مستمدة من الترجمة بجانب أدوات التحرير المعتادة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.30.3": {
    "site": {
      "summary": {
        "en": "Large resumable originals are transferred in parts during media ingest.",
        "ar": "تُنقل الملفات الأصلية الكبيرة القابلة للاستئناف على دفعات عند إدخالها إلى نظام الوسائط."
      },
      "highlights": [
        {
          "en": "Large resumable originals are transferred in parts during media ingest.",
          "ar": "تُنقل الملفات الأصلية الكبيرة القابلة للاستئناف على دفعات عند إدخالها إلى نظام الوسائط.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Large resumable originals are transferred in parts during media ingest.",
        "ar": "تُنقل الملفات الأصلية الكبيرة القابلة للاستئناف على دفعات عند إدخالها إلى نظام الوسائط."
      },
      "highlights": [
        {
          "en": "Large resumable originals are transferred in parts during media ingest.",
          "ar": "تُنقل الملفات الأصلية الكبيرة القابلة للاستئناف على دفعات عند إدخالها إلى نظام الوسائط.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.30.2": {
    "site": {
      "summary": {
        "en": "Caption translation can finish while individual lines that need attention stay available for review.",
        "ar": "يمكن أن تنتهي ترجمة المرئي مع إبقاء الأسطر التي تحتاج إلى تدقيق متاحة للمراجعة."
      },
      "highlights": [
        {
          "en": "Caption translation can finish while individual lines that need attention stay available for review.",
          "ar": "يمكن أن تنتهي ترجمة المرئي مع إبقاء الأسطر التي تحتاج إلى تدقيق متاحة للمراجعة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Caption translation can finish while individual lines that need attention stay available for review.",
        "ar": "يمكن أن تنتهي ترجمة المرئي مع إبقاء الأسطر التي تحتاج إلى تدقيق متاحة للمراجعة."
      },
      "highlights": [
        {
          "en": "Caption translation can finish while individual lines that need attention stay available for review.",
          "ar": "يمكن أن تنتهي ترجمة المرئي مع إبقاء الأسطر التي تحتاج إلى تدقيق متاحة للمراجعة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.30": {
    "site": {
      "summary": {
        "en": "Failed caption lines can be retried without starting the whole translation over.",
        "ar": "يمكن إعادة محاولة ترجمة الأسطر التي تعذّرت معالجتها دون بدء الترجمة كاملة من جديد."
      },
      "highlights": [
        {
          "en": "Failed caption lines can be retried without starting the whole translation over.",
          "ar": "يمكن إعادة محاولة ترجمة الأسطر التي تعذّرت معالجتها دون بدء الترجمة كاملة من جديد.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Failed caption lines can be retried without starting the whole translation over.",
        "ar": "يمكن إعادة محاولة ترجمة الأسطر التي تعذّرت معالجتها دون بدء الترجمة كاملة من جديد."
      },
      "highlights": [
        {
          "en": "Failed caption lines can be retried without starting the whole translation over.",
          "ar": "يمكن إعادة محاولة ترجمة الأسطر التي تعذّرت معالجتها دون بدء الترجمة كاملة من جديد.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.29.3": {
    "site": {
      "summary": {
        "en": "Add missed captions, chapters or other companion files to an upload that already exists.",
        "ar": "يمكنك إرفاق ملفات الترجمة أو الفصول أو الملفات المكملة التي لم تُضف إلى مرئي مرفوع سابقًا."
      },
      "highlights": [
        {
          "en": "Add missed captions, chapters or other companion files to an upload that already exists.",
          "ar": "يمكنك إرفاق ملفات الترجمة أو الفصول أو الملفات المكملة التي لم تُضف إلى مرئي مرفوع سابقًا.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Add missed captions, chapters or other companion files to an upload that already exists.",
        "ar": "يمكنك إرفاق ملفات الترجمة أو الفصول أو الملفات المكملة التي لم تُضف إلى مرئي مرفوع سابقًا."
      },
      "highlights": [
        {
          "en": "Add missed captions, chapters or other companion files to an upload that already exists.",
          "ar": "يمكنك إرفاق ملفات الترجمة أو الفصول أو الملفات المكملة التي لم تُضف إلى مرئي مرفوع سابقًا.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.29.2": {
    "site": {
      "summary": {
        "en": "Signing in from Studio returns you to the page you were trying to open.",
        "ar": "يعيدك تسجيل الدخول من الاستوديو إلى الصفحة التي كنت تحاول فتحها."
      },
      "highlights": [
        {
          "en": "Signing in from Studio returns you to the page you were trying to open.",
          "ar": "يعيدك تسجيل الدخول من الاستوديو إلى الصفحة التي كنت تحاول فتحها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.28.7": {
    "site": {
      "summary": {
        "en": "Simultaneous chunks of a resumable upload no longer compete to update its progress.",
        "ar": "لم تعد دفعات الرفع القابل للاستئناف تتنافس على تسجيل تقدمه عند وصولها في الوقت نفسه."
      },
      "highlights": [
        {
          "en": "Simultaneous chunks of a resumable upload no longer compete to update its progress.",
          "ar": "لم تعد دفعات الرفع القابل للاستئناف تتنافس على تسجيل تقدمه عند وصولها في الوقت نفسه.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Simultaneous chunks of a resumable upload no longer compete to update its progress.",
        "ar": "لم تعد دفعات الرفع القابل للاستئناف تتنافس على تسجيل تقدمه عند وصولها في الوقت نفسه."
      },
      "highlights": [
        {
          "en": "Simultaneous chunks of a resumable upload no longer compete to update its progress.",
          "ar": "لم تعد دفعات الرفع القابل للاستئناف تتنافس على تسجيل تقدمه عند وصولها في الوقت نفسه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.28.5": {
    "site": {
      "summary": {
        "en": "Navigation checks access to community posts and keeps sign-in diagnostics out of the way of page transitions.",
        "ar": "يتحقق التنقل من صلاحية فتح منشورات المجتمع، ولا تؤخر إجراءات تشخيص تسجيل الدخول الانتقال بين الصفحات."
      },
      "highlights": [
        {
          "en": "Navigation checks access to community posts and keeps sign-in diagnostics out of the way of page transitions.",
          "ar": "يتحقق التنقل من صلاحية فتح منشورات المجتمع، ولا تؤخر إجراءات تشخيص تسجيل الدخول الانتقال بين الصفحات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.28.4": {
    "site": {
      "summary": {
        "en": "If an upload is interrupted just after a video is created, the upload can recover the existing video.",
        "ar": "إذا انقطع الرفع بعد إنشاء المرئي مباشرة، يمكن متابعة الرفع باستخدام المرئي الموجود."
      },
      "highlights": [
        {
          "en": "If an upload is interrupted just after a video is created, the upload can recover the existing video.",
          "ar": "إذا انقطع الرفع بعد إنشاء المرئي مباشرة، يمكن متابعة الرفع باستخدام المرئي الموجود.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "If an upload is interrupted just after a video is created, the upload can recover the existing video.",
        "ar": "إذا انقطع الرفع بعد إنشاء المرئي مباشرة، يمكن متابعة الرفع باستخدام المرئي الموجود."
      },
      "highlights": [
        {
          "en": "If an upload is interrupted just after a video is created, the upload can recover the existing video.",
          "ar": "إذا انقطع الرفع بعد إنشاء المرئي مباشرة، يمكن متابعة الرفع باستخدام المرئي الموجود.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.28.3": {
    "site": {
      "summary": {
        "en": "Find and cite sources from Qaf in community posts. The header also uses a consistent menu font.",
        "ar": "يمكنك العثور على مصادر من قاف والاستشهاد بها في منشورات المجتمع. ويستخدم رأس الصفحة خطًا موحدًا للقوائم."
      },
      "highlights": [
        {
          "en": "Find and cite sources from Qaf in community posts. The header also uses a consistent menu font.",
          "ar": "يمكنك العثور على مصادر من قاف والاستشهاد بها في منشورات المجتمع. ويستخدم رأس الصفحة خطًا موحدًا للقوائم.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Costs separates billed charges from per-environment usage, with daily charts in your local calendar.",
        "ar": "تفصل صفحة التكاليف الرسوم المفوترة عن استخدام كل بيئة، وتعرض رسومًا بيانية يومية بحسب تقويمك."
      },
      "highlights": [
        {
          "en": "Costs separates billed charges from per-environment usage, with daily charts in your local calendar.",
          "ar": "تفصل صفحة التكاليف الرسوم المفوترة عن استخدام كل بيئة، وتعرض رسومًا بيانية يومية بحسب تقويمك.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.28.2": {
    "admin": {
      "summary": {
        "en": "The Errors page can provide diagnostic log downloads for reports from native apps.",
        "ar": "يمكن لصفحة الأخطاء إتاحة تنزيل سجلات التشخيص للبلاغات الواردة من التطبيقات الأصلية."
      },
      "highlights": [
        {
          "en": "The Errors page can provide diagnostic log downloads for reports from native apps.",
          "ar": "يمكن لصفحة الأخطاء إتاحة تنزيل سجلات التشخيص للبلاغات الواردة من التطبيقات الأصلية.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.26.5": {
    "site": {
      "summary": {
        "en": "The player lets you switch credit display and see sources for the video you are watching.",
        "ar": "يتيح لك المشغّل تبديل عرض نسب المحتوى والاطّلاع على مصادر المرئي الذي تشاهده."
      },
      "highlights": [
        {
          "en": "The player lets you switch credit display and see sources for the video you are watching.",
          "ar": "يتيح لك المشغّل تبديل عرض نسب المحتوى والاطّلاع على مصادر المرئي الذي تشاهده.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.26.4": {
    "site": {
      "summary": {
        "en": "Browse upcoming events on the calendar and set quiet hours for notifications, including around prayer times.",
        "ar": "تصفّح الفعاليات المقبلة في التقويم واضبط أوقات هدوء الإشعارات، بما فيها أوقات الصلاة."
      },
      "highlights": [
        {
          "en": "See upcoming events in a channel’s schedule as well as on the main calendar.",
          "ar": "اطّلع على الفعاليات المقبلة في جدول القناة وفي التقويم الرئيسي.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.26.3": {
    "site": {
      "summary": {
        "en": "Find the download action on the watch page when a video allows downloads, and subscribe to event calendars.",
        "ar": "يمكنك العثور على خيار التنزيل في صفحة المشاهدة للمرئيات التي تسمح به، والاشتراك في تقاويم الفعاليات."
      },
      "highlights": [
        {
          "en": "Find the download action on the watch page when a video allows downloads, and subscribe to event calendars.",
          "ar": "يمكنك العثور على خيار التنزيل في صفحة المشاهدة للمرئيات التي تسمح به، والاشتراك في تقاويم الفعاليات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.26.2": {
    "site": {
      "summary": {
        "en": "When enabled, Listen mode offers a mini player, queue and sleep timer. Creators can manage offline download permission in Studio.",
        "ar": "عند تفعيل وضع الاستماع، يتوفر مشغّل مصغّر وقائمة انتظار ومؤقت نوم. ويمكن للمنشئين ضبط إذن التنزيل دون اتصال في الاستوديو."
      },
      "highlights": [
        {
          "en": "When enabled, Listen mode offers a mini player, queue and sleep timer. Creators can manage offline download permission in Studio.",
          "ar": "عند تفعيل وضع الاستماع، يتوفر مشغّل مصغّر وقائمة انتظار ومؤقت نوم. ويمكن للمنشئين ضبط إذن التنزيل دون اتصال في الاستوديو.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Admin includes a page for age rules and controls for revoking access to downloads.",
        "ar": "تضم لوحة الإدارة صفحة لقواعد العمر وإجراءات لإلغاء إذن التنزيل."
      },
      "highlights": [
        {
          "en": "Admin includes a page for age rules and controls for revoking access to downloads.",
          "ar": "تضم لوحة الإدارة صفحة لقواعد العمر وإجراءات لإلغاء إذن التنزيل.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.26": {
    "site": {
      "summary": {
        "en": "Creators can choose whether a video supports downloads, and supported videos can provide a separate audio stream.",
        "ar": "يمكن للمنشئين تحديد ما إذا كان المرئي يسمح بالتنزيل، ويمكن للمرئيات المدعومة توفير مسار استماع مستقل."
      },
      "highlights": [
        {
          "en": "Creators can choose whether a video supports downloads, and supported videos can provide a separate audio stream.",
          "ar": "يمكن للمنشئين تحديد ما إذا كان المرئي يسمح بالتنزيل، ويمكن للمرئيات المدعومة توفير مسار استماع مستقل.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.12": {
    "admin": {
      "summary": {
        "en": "Find published videos with high dynamic range and select which ones to re-encode.",
        "ar": "يمكنك العثور على المرئيات المنشورة ذات النطاق الديناميكي العالي واختيار ما تريد إعادة ترميزه."
      },
      "highlights": [
        {
          "en": "Find published videos with high dynamic range and select which ones to re-encode.",
          "ar": "يمكنك العثور على المرئيات المنشورة ذات النطاق الديناميكي العالي واختيار ما تريد إعادة ترميزه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.11": {
    "site": {
      "summary": {
        "en": "Your personal data export includes what happened to reports you filed.",
        "ar": "يتضمن تصدير بياناتك الشخصية نتيجة البلاغات التي قدمتها."
      },
      "highlights": [
        {
          "en": "Your personal data export includes what happened to reports you filed.",
          "ar": "يتضمن تصدير بياناتك الشخصية نتيجة البلاغات التي قدمتها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.10": {
    "site": {
      "summary": {
        "en": "Rollout checks verify which deployed version responded before traffic is moved to it.",
        "ar": "تتحقق اختبارات النشر من الإصدار الذي استجاب قبل تحويل الزيارات إليه."
      },
      "highlights": [
        {
          "en": "Rollout checks verify which deployed version responded before traffic is moved to it.",
          "ar": "تتحقق اختبارات النشر من الإصدار الذي استجاب قبل تحويل الزيارات إليه.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Rollout checks verify which deployed version responded before traffic is moved to it.",
        "ar": "تتحقق اختبارات النشر من الإصدار الذي استجاب قبل تحويل الزيارات إليه."
      },
      "highlights": [
        {
          "en": "Rollout checks verify which deployed version responded before traffic is moved to it.",
          "ar": "تتحقق اختبارات النشر من الإصدار الذي استجاب قبل تحويل الزيارات إليه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.9": {
    "site": {
      "summary": {
        "en": "An import retries its own file when it does not match, keeping the published video in place.",
        "ar": "يعيد الاستيراد محاولة إرسال ملفه عند عدم التطابق مع إبقاء المرئي المنشور كما هو."
      },
      "highlights": [
        {
          "en": "An import retries its own file when it does not match, keeping the published video in place.",
          "ar": "يعيد الاستيراد محاولة إرسال ملفه عند عدم التطابق مع إبقاء المرئي المنشور كما هو.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "An import retries its own file when it does not match, keeping the published video in place.",
        "ar": "يعيد الاستيراد محاولة إرسال ملفه عند عدم التطابق مع إبقاء المرئي المنشور كما هو."
      },
      "highlights": [
        {
          "en": "An import retries its own file when it does not match, keeping the published video in place.",
          "ar": "يعيد الاستيراد محاولة إرسال ملفه عند عدم التطابق مع إبقاء المرئي المنشور كما هو.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.7": {
    "site": {
      "summary": {
        "en": "A paused tab stops saving watch progress. If storage is busy, saving can retry later.",
        "ar": "يتوقف التبويب المتوقف مؤقتًا عن حفظ موضع المشاهدة، ويمكن إعادة المحاولة لاحقًا إذا كانت خدمة التخزين مشغولة."
      },
      "highlights": [
        {
          "en": "A paused tab stops saving watch progress. If storage is busy, saving can retry later.",
          "ar": "يتوقف التبويب المتوقف مؤقتًا عن حفظ موضع المشاهدة، ويمكن إعادة المحاولة لاحقًا إذا كانت خدمة التخزين مشغولة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Service requests are accepted only on the service’s assigned hostname.",
        "ar": "لا تُقبل طلبات الخدمة إلا على اسم المضيف المخصص لها."
      },
      "highlights": [
        {
          "en": "Service requests are accepted only on the service’s assigned hostname.",
          "ar": "لا تُقبل طلبات الخدمة إلا على اسم المضيف المخصص لها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.6": {
    "admin": {
      "summary": {
        "en": "Operations reports keep full details encrypted and limit what is written to public logs.",
        "ar": "تحفظ تقارير العمليات التفاصيل الكاملة مشفّرة وتحدّ مما يُكتب في السجلات العلنية."
      },
      "highlights": [
        {
          "en": "Operations reports keep full details encrypted and limit what is written to public logs.",
          "ar": "تحفظ تقارير العمليات التفاصيل الكاملة مشفّرة وتحدّ مما يُكتب في السجلات العلنية.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.5": {
    "site": {
      "summary": {
        "en": "The video list uses an index for title and category lookups, including title searches across channels.",
        "ar": "تستخدم قائمة المرئيات فهرسًا للبحث بالعنوان أو التصنيف، بما في ذلك البحث بالعنوان عبر القنوات."
      },
      "highlights": [
        {
          "en": "The video list uses an index for title and category lookups, including title searches across channels.",
          "ar": "تستخدم قائمة المرئيات فهرسًا للبحث بالعنوان أو التصنيف، بما في ذلك البحث بالعنوان عبر القنوات.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "The video list uses an index for title and category lookups, including title searches across channels.",
        "ar": "تستخدم قائمة المرئيات فهرسًا للبحث بالعنوان أو التصنيف، بما في ذلك البحث بالعنوان عبر القنوات."
      },
      "highlights": [
        {
          "en": "The video list uses an index for title and category lookups, including title searches across channels.",
          "ar": "تستخدم قائمة المرئيات فهرسًا للبحث بالعنوان أو التصنيف، بما في ذلك البحث بالعنوان عبر القنوات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.4": {
    "site": {
      "summary": {
        "en": "Creators may be asked to accept the Creator Terms before continuing, when that requirement is enabled.",
        "ar": "قد يُطلب من المنشئين قبول شروط المنشئين قبل المتابعة عند تفعيل هذا الشرط."
      },
      "highlights": [
        {
          "en": "Creators may be asked to accept the Creator Terms before continuing, when that requirement is enabled.",
          "ar": "قد يُطلب من المنشئين قبول شروط المنشئين قبل المتابعة عند تفعيل هذا الشرط.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "A channel cannot be transferred once a moderator starts reviewing a report about it.",
        "ar": "لا يمكن نقل ملكية قناة بعد أن يبدأ المشرف مراجعة بلاغ عنها."
      },
      "highlights": [
        {
          "en": "A channel cannot be transferred once a moderator starts reviewing a report about it.",
          "ar": "لا يمكن نقل ملكية قناة بعد أن يبدأ المشرف مراجعة بلاغ عنها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.3": {
    "site": {
      "summary": {
        "en": "Anyone can report content. Child safety reports are prioritized and trigger an alert.",
        "ar": "يمكن لأي شخص الإبلاغ عن محتوى. وتُعطى بلاغات سلامة الأطفال الأولوية ويُرسل تنبيه بشأنها."
      },
      "highlights": [
        {
          "en": "Anyone can report content. Child safety reports are prioritized and trigger an alert.",
          "ar": "يمكن لأي شخص الإبلاغ عن محتوى. وتُعطى بلاغات سلامة الأطفال الأولوية ويُرسل تنبيه بشأنها.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Assigning an official handle outside the site team requires a second confirmation.",
        "ar": "يتطلب إسناد معرّف رسمي إلى شخص من خارج فريق الموقع تأكيدًا ثانيًا."
      },
      "highlights": [
        {
          "en": "Assigning an official handle outside the site team requires a second confirmation.",
          "ar": "يتطلب إسناد معرّف رسمي إلى شخص من خارج فريق الموقع تأكيدًا ثانيًا.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25.2": {
    "site": {
      "summary": {
        "en": "Channel transfer emails arrive in the recipient’s language.",
        "ar": "تصل رسائل نقل ملكية القناة بلغة المستلم."
      },
      "highlights": [
        {
          "en": "Channel transfer emails arrive in the recipient’s language.",
          "ar": "تصل رسائل نقل ملكية القناة بلغة المستلم.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Manage app release notes and channels in app configuration, or stop an open channel transfer from the channel page.",
        "ar": "يمكنك إدارة ملاحظات إصدارات التطبيقات وقنواتها في إعدادات التطبيقات أو إيقاف عرض نقل مفتوح من صفحة القناة."
      },
      "highlights": [
        {
          "en": "Manage app release notes and channels in app configuration, or stop an open channel transfer from the channel page.",
          "ar": "يمكنك إدارة ملاحظات إصدارات التطبيقات وقنواتها في إعدادات التطبيقات أو إيقاف عرض نقل مفتوح من صفحة القناة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.25": {
    "admin": {
      "summary": {
        "en": "Manage names and descriptions in English and Arabic, and see who receives and approves workflow requests.",
        "ar": "يمكنك إدارة الأسماء والأوصاف بالعربية والإنجليزية ومعرفة مستلمي طلبات سير العمل ومن يعتمدها."
      },
      "highlights": [
        {
          "en": "Manage names and descriptions in English and Arabic, and see who receives and approves workflow requests.",
          "ar": "يمكنك إدارة الأسماء والأوصاف بالعربية والإنجليزية ومعرفة مستلمي طلبات سير العمل ومن يعتمدها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24.8": {
    "site": {
      "summary": {
        "en": "Upload files in more video formats and review sent and received channel transfer offers in one place.",
        "ar": "يمكنك رفع ملفات مرئية بتنسيقات إضافية ومراجعة عروض نقل القنوات المرسلة والواردة في مكان واحد."
      },
      "highlights": [
        {
          "en": "Upload files in more video formats and review sent and received channel transfer offers in one place.",
          "ar": "يمكنك رفع ملفات مرئية بتنسيقات إضافية ومراجعة عروض نقل القنوات المرسلة والواردة في مكان واحد.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "App update configuration includes public keys for verifying updates in each environment.",
        "ar": "تتضمن إعدادات تحديث التطبيقات مفاتيح عامة للتحقق من التحديثات في كل بيئة."
      },
      "highlights": [
        {
          "en": "App update configuration includes public keys for verifying updates in each environment.",
          "ar": "تتضمن إعدادات تحديث التطبيقات مفاتيح عامة للتحقق من التحديثات في كل بيئة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24.7": {
    "site": {
      "summary": {
        "en": "App configuration can indicate when update verification keys have not been configured.",
        "ar": "يمكن لإعدادات التطبيقات الإشارة إلى عدم إعداد مفاتيح التحقق من التحديثات."
      },
      "highlights": [
        {
          "en": "App configuration can indicate when update verification keys have not been configured.",
          "ar": "يمكن لإعدادات التطبيقات الإشارة إلى عدم إعداد مفاتيح التحقق من التحديثات.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "App configuration can indicate when update verification keys have not been configured.",
        "ar": "يمكن لإعدادات التطبيقات الإشارة إلى عدم إعداد مفاتيح التحقق من التحديثات."
      },
      "highlights": [
        {
          "en": "App configuration can indicate when update verification keys have not been configured.",
          "ar": "يمكن لإعدادات التطبيقات الإشارة إلى عدم إعداد مفاتيح التحقق من التحديثات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24.6": {
    "site": {
      "summary": {
        "en": "Studio includes premiere, event tag and chat settings. Creators can review held chat messages.",
        "ar": "يضم الاستوديو إعدادات العرض الأول ووسوم الفعاليات والدردشة. ويمكن للمنشئين مراجعة الرسائل المحتجزة."
      },
      "highlights": [
        {
          "en": "Studio includes premiere, event tag and chat settings. Creators can review held chat messages.",
          "ar": "يضم الاستوديو إعدادات العرض الأول ووسوم الفعاليات والدردشة. ويمكن للمنشئين مراجعة الرسائل المحتجزة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Live chat can hold messages for moderators according to the creator’s settings.",
        "ar": "يمكن احتجاز رسائل الدردشة المباشرة لمراجعة المشرفين بحسب إعدادات المنشئ."
      },
      "highlights": [
        {
          "en": "Live chat can hold messages for moderators according to the creator’s settings.",
          "ar": "يمكن احتجاز رسائل الدردشة المباشرة لمراجعة المشرفين بحسب إعدادات المنشئ.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24.5": {
    "site": {
      "summary": {
        "en": "Channel owners can offer ownership to a channel admin, who decides whether to accept.",
        "ar": "يمكن لمالك القناة عرض نقل ملكيتها على أحد مديريها ليقرر قبول العرض."
      },
      "highlights": [
        {
          "en": "Channel owners can offer ownership to a channel admin, who decides whether to accept.",
          "ar": "يمكن لمالك القناة عرض نقل ملكيتها على أحد مديريها ليقرر قبول العرض.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24.4": {
    "site": {
      "summary": {
        "en": "Private live video links stay specific to the person who requested them. Missed cache clears are retried.",
        "ar": "تبقى روابط البث الخاص مخصصة لمن طلبها، وتُعاد محاولة مسح النسخ المؤقتة عند التعذّر."
      },
      "highlights": [
        {
          "en": "Private live video links stay specific to the person who requested them. Missed cache clears are retried.",
          "ar": "تبقى روابط البث الخاص مخصصة لمن طلبها، وتُعاد محاولة مسح النسخ المؤقتة عند التعذّر.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Private live video links stay specific to the person who requested them. Missed cache clears are retried.",
        "ar": "تبقى روابط البث الخاص مخصصة لمن طلبها، وتُعاد محاولة مسح النسخ المؤقتة عند التعذّر."
      },
      "highlights": [
        {
          "en": "Private live video links stay specific to the person who requested them. Missed cache clears are retried.",
          "ar": "تبقى روابط البث الخاص مخصصة لمن طلبها، وتُعاد محاولة مسح النسخ المؤقتة عند التعذّر.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24.3": {
    "admin": {
      "summary": {
        "en": "Tier pages show when a change has been submitted for approval.",
        "ar": "توضح صفحات المستويات متى أُرسل تغيير للموافقة عليه."
      },
      "highlights": [
        {
          "en": "Tier pages show when a change has been submitted for approval.",
          "ar": "توضح صفحات المستويات متى أُرسل تغيير للموافقة عليه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24.2": {
    "admin": {
      "summary": {
        "en": "Tier changes can go through approval, and transferred channels are checked again for two days.",
        "ar": "يمكن إخضاع تغييرات المستويات للموافقة، وتُعاد مراقبة القنوات بعد نقلها لمدة يومين."
      },
      "highlights": [
        {
          "en": "Tier changes can go through approval, and transferred channels are checked again for two days.",
          "ar": "يمكن إخضاع تغييرات المستويات للموافقة، وتُعاد مراقبة القنوات بعد نقلها لمدة يومين.",
          "kind": "improved"
        }
      ]
    },
    "site": {
      "summary": {
        "en": "Account privacy requests can use the signed-in profile, and the platform can provide curated Islamic seasons.",
        "ar": "يمكن إرسال طلبات خصوصية الحساب من الملف الشخصي المستخدم، ويمكن للمنصة توفير قائمة بالمواسم الإسلامية."
      },
      "highlights": [
        {
          "en": "Account privacy requests can use the signed-in profile, and the platform can provide curated Islamic seasons.",
          "ar": "يمكن إرسال طلبات خصوصية الحساب من الملف الشخصي المستخدم، ويمكن للمنصة توفير قائمة بالمواسم الإسلامية.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.24": {
    "site": {
      "summary": {
        "en": "Prayer times and Hijri dates are available by city without signing in.",
        "ar": "تتوفر مواقيت الصلاة والتواريخ الهجرية بحسب المدينة دون تسجيل الدخول."
      },
      "highlights": [
        {
          "en": "Prayer times and Hijri dates are available by city without signing in.",
          "ar": "تتوفر مواقيت الصلاة والتواريخ الهجرية بحسب المدينة دون تسجيل الدخول.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Monitor database capacity from Costs, Operations and Status, with email alerts as capacity fills.",
        "ar": "يمكنك متابعة سعة قاعدة البيانات من صفحات التكاليف والعمليات والحالة وتلقي تنبيهات بريدية عند اقتراب امتلائها."
      },
      "highlights": [
        {
          "en": "Monitor database capacity from Costs, Operations and Status, with email alerts as capacity fills.",
          "ar": "يمكنك متابعة سعة قاعدة البيانات من صفحات التكاليف والعمليات والحالة وتلقي تنبيهات بريدية عند اقتراب امتلائها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.22.7": {
    "site": {
      "summary": {
        "en": "Creators can download their own captions. Translation can start from the published track when there is no draft.",
        "ar": "يمكن للمنشئين تنزيل ملفات ترجمتهم. ويمكن بدء الترجمة من المسار المنشور عند عدم وجود مسودة."
      },
      "highlights": [
        {
          "en": "Creators can download their own captions. Translation can start from the published track when there is no draft.",
          "ar": "يمكن للمنشئين تنزيل ملفات ترجمتهم. ويمكن بدء الترجمة من المسار المنشور عند عدم وجود مسودة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.22.6": {
    "admin": {
      "summary": {
        "en": "The Imports page shows attempts, the next retry and logs, and lets staff cancel jobs.",
        "ar": "تعرض صفحة الاستيراد المحاولات وموعد إعادة المحاولة والسجلات، وتتيح للمشرفين إلغاء المهام."
      },
      "highlights": [
        {
          "en": "The Imports page shows attempts, the next retry and logs, and lets staff cancel jobs.",
          "ar": "تعرض صفحة الاستيراد المحاولات وموعد إعادة المحاولة والسجلات، وتتيح للمشرفين إلغاء المهام.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.22.5": {
    "site": {
      "summary": {
        "en": "Your home page links to Continue watching, Watch later and liked videos. Caption downloads can appear in the player menu when enabled.",
        "ar": "تتيح لك الصفحة الرئيسية متابعة المشاهدة والوصول إلى المشاهدة لاحقًا والمرئيات التي أعجبتك. ويمكن إظهار تنزيل الترجمة في قائمة المشغّل عند تفعيله."
      },
      "highlights": [
        {
          "en": "Your home page links to Continue watching, Watch later and liked videos. Caption downloads can appear in the player menu when enabled.",
          "ar": "تتيح لك الصفحة الرئيسية متابعة المشاهدة والوصول إلى المشاهدة لاحقًا والمرئيات التي أعجبتك. ويمكن إظهار تنزيل الترجمة في قائمة المشغّل عند تفعيله.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Caption attribution for Qur’an passages appears in Studio and travels with served captions.",
        "ar": "يظهر نسب مصدر الآيات في الاستوديو ويُدرج مع ملفات الترجمة المقدمة."
      },
      "highlights": [
        {
          "en": "Caption attribution for Qur’an passages appears in Studio and travels with served captions.",
          "ar": "يظهر نسب مصدر الآيات في الاستوديو ويُدرج مع ملفات الترجمة المقدمة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.22.2": {
    "site": {
      "summary": {
        "en": "Channels without a name still open, and translated Qur’an captions handle nested quotes and Arabic edition labels.",
        "ar": "تفتح القنوات حتى إذا لم يكن لها اسم، وتتعامل ترجمات الآيات مع الاقتباسات المتداخلة وأسماء الطبعات بالعربية."
      },
      "highlights": [
        {
          "en": "Channels without a name still open, and translated Qur’an captions handle nested quotes and Arabic edition labels.",
          "ar": "تفتح القنوات حتى إذا لم يكن لها اسم، وتتعامل ترجمات الآيات مع الاقتباسات المتداخلة وأسماء الطبعات بالعربية.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.22": {
    "admin": {
      "summary": {
        "en": "Admin Tools can stage video renditions and send import errors to the Errors page.",
        "ar": "يمكن لأدوات الإدارة تجهيز نسخ المرئيات وإرسال أخطاء الاستيراد إلى صفحة الأخطاء."
      },
      "highlights": [
        {
          "en": "Admin Tools can stage video renditions and send import errors to the Errors page.",
          "ar": "يمكن لأدوات الإدارة تجهيز نسخ المرئيات وإرسال أخطاء الاستيراد إلى صفحة الأخطاء.",
          "kind": "improved"
        }
      ]
    },
    "site": {
      "summary": {
        "en": "Subtitle downloads use the captions associated with the individual video.",
        "ar": "تستخدم تنزيلات الترجمة الملفات المرتبطة بالمرئي نفسه."
      },
      "highlights": [
        {
          "en": "Subtitle downloads use the captions associated with the individual video.",
          "ar": "تستخدم تنزيلات الترجمة الملفات المرتبطة بالمرئي نفسه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.21.7": {
    "site": {
      "summary": {
        "en": "Search pages pick up at the last result when you load more, and processing checks use more targeted lookups.",
        "ar": "تتابع صفحات البحث من النتيجة الأخيرة عند تحميل المزيد، وتصل عمليات التحقق من المعالجة إلى السجلات المطلوبة مباشرة."
      },
      "highlights": [
        {
          "en": "Search pages pick up at the last result when you load more, and processing checks use more targeted lookups.",
          "ar": "تتابع صفحات البحث من النتيجة الأخيرة عند تحميل المزيد، وتصل عمليات التحقق من المعالجة إلى السجلات المطلوبة مباشرة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Search pages pick up at the last result when you load more, and processing checks use more targeted lookups.",
        "ar": "تتابع صفحات البحث من النتيجة الأخيرة عند تحميل المزيد، وتصل عمليات التحقق من المعالجة إلى السجلات المطلوبة مباشرة."
      },
      "highlights": [
        {
          "en": "Search pages pick up at the last result when you load more, and processing checks use more targeted lookups.",
          "ar": "تتابع صفحات البحث من النتيجة الأخيرة عند تحميل المزيد، وتصل عمليات التحقق من المعالجة إلى السجلات المطلوبة مباشرة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.21.6": {
    "site": {
      "summary": {
        "en": "Tabs stay on one row and move overflow into More. Empty channel tabs stay hidden.",
        "ar": "تبقى التبويبات في صف واحد وتنتقل التبويبات الزائدة إلى قائمة المزيد. وتظل تبويبات القناة الفارغة مخفية."
      },
      "highlights": [
        {
          "en": "Tabs stay on one row and move overflow into More. Empty channel tabs stay hidden.",
          "ar": "تبقى التبويبات في صف واحد وتنتقل التبويبات الزائدة إلى قائمة المزيد. وتظل تبويبات القناة الفارغة مخفية.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Tabs stay on one row and move overflow into More. Empty channel tabs stay hidden.",
        "ar": "تبقى التبويبات في صف واحد وتنتقل التبويبات الزائدة إلى قائمة المزيد. وتظل تبويبات القناة الفارغة مخفية."
      },
      "highlights": [
        {
          "en": "Tabs stay on one row and move overflow into More. Empty channel tabs stay hidden.",
          "ar": "تبقى التبويبات في صف واحد وتنتقل التبويبات الزائدة إلى قائمة المزيد. وتظل تبويبات القناة الفارغة مخفية.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.21.5": {
    "site": {
      "summary": {
        "en": "Explore can rank popular content by language, and home categories have names in Arabic and English.",
        "ar": "يمكن لصفحة الاستكشاف ترتيب المحتوى الرائج بحسب اللغة، وتظهر أسماء تصنيفات الصفحة الرئيسية بالعربية والإنجليزية."
      },
      "highlights": [
        {
          "en": "Explore can rank popular content by language, and home categories have names in Arabic and English.",
          "ar": "يمكن لصفحة الاستكشاف ترتيب المحتوى الرائج بحسب اللغة، وتظهر أسماء تصنيفات الصفحة الرئيسية بالعربية والإنجليزية.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Staff can import videos and attach captions, chapters, a thumbnail, a playlist and a publish date.",
        "ar": "يمكن للمشرفين استيراد المرئيات وإرفاق الترجمة والفصول والصورة المصغرة وقائمة التشغيل وتاريخ النشر."
      },
      "highlights": [
        {
          "en": "Staff can import videos and attach captions, chapters, a thumbnail, a playlist and a publish date.",
          "ar": "يمكن للمشرفين استيراد المرئيات وإرفاق الترجمة والفصول والصورة المصغرة وقائمة التشغيل وتاريخ النشر.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.21.4": {
    "site": {
      "summary": {
        "en": "A video keeps its saved position when multiple parts of the page read watch progress at once.",
        "ar": "يحتفظ المرئي بموضع المشاهدة المحفوظ عندما تقرأه عدة أجزاء من الصفحة في الوقت نفسه."
      },
      "highlights": [
        {
          "en": "A video keeps its saved position when multiple parts of the page read watch progress at once.",
          "ar": "يحتفظ المرئي بموضع المشاهدة المحفوظ عندما تقرأه عدة أجزاء من الصفحة في الوقت نفسه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.21.3": {
    "site": {
      "summary": {
        "en": "Account lookups and dependencies received security fixes.",
        "ar": "تلقى البحث في بيانات الحسابات والمكونات البرمجية إصلاحات أمنية."
      },
      "highlights": [
        {
          "en": "Account lookups and dependencies received security fixes.",
          "ar": "تلقى البحث في بيانات الحسابات والمكونات البرمجية إصلاحات أمنية.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Account lookups and dependencies received security fixes.",
        "ar": "تلقى البحث في بيانات الحسابات والمكونات البرمجية إصلاحات أمنية."
      },
      "highlights": [
        {
          "en": "Account lookups and dependencies received security fixes.",
          "ar": "تلقى البحث في بيانات الحسابات والمكونات البرمجية إصلاحات أمنية.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.21.2": {
    "site": {
      "summary": {
        "en": "The release tightens permissions for deployment workflows and strengthens checks for thumbnail addresses.",
        "ar": "يحدّ هذا الإصدار من صلاحيات إجراءات النشر ويعزّز التحقق من عناوين الصور المصغرة."
      },
      "highlights": [
        {
          "en": "The release tightens permissions for deployment workflows and strengthens checks for thumbnail addresses.",
          "ar": "يحدّ هذا الإصدار من صلاحيات إجراءات النشر ويعزّز التحقق من عناوين الصور المصغرة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "The release tightens permissions for deployment workflows and strengthens checks for thumbnail addresses.",
        "ar": "يحدّ هذا الإصدار من صلاحيات إجراءات النشر ويعزّز التحقق من عناوين الصور المصغرة."
      },
      "highlights": [
        {
          "en": "The release tightens permissions for deployment workflows and strengthens checks for thumbnail addresses.",
          "ar": "يحدّ هذا الإصدار من صلاحيات إجراءات النشر ويعزّز التحقق من عناوين الصور المصغرة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.21": {
    "site": {
      "summary": {
        "en": "The signed-out home page shows the active theme’s artwork, and the account picker distinguishes personal profiles from channels.",
        "ar": "تعرض الصفحة الرئيسية قبل تسجيل الدخول صور المظهر النشط، ويميّز محدد الحساب بين الملفات الشخصية والقنوات."
      },
      "highlights": [
        {
          "en": "The signed-out home page shows the active theme’s artwork, and the account picker distinguishes personal profiles from channels.",
          "ar": "تعرض الصفحة الرئيسية قبل تسجيل الدخول صور المظهر النشط، ويميّز محدد الحساب بين الملفات الشخصية والقنوات.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Manage YouTube import access by tier and configure its connection in Videos Admin.",
        "ar": "يمكنك إدارة إتاحة الاستيراد من يوتيوب بحسب المستوى وضبط الاتصال به من لوحة الإدارة."
      },
      "highlights": [
        {
          "en": "Manage YouTube import access by tier and configure its connection in Videos Admin.",
          "ar": "يمكنك إدارة إتاحة الاستيراد من يوتيوب بحسب المستوى وضبط الاتصال به من لوحة الإدارة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.19.7": {
    "site": {
      "summary": {
        "en": "Hidden tiers are visible to their holders, and staff can still manage grants and invitations.",
        "ar": "تظهر المستويات المخفية لأصحابها، ويمكن للمشرفين الاستمرار في إدارة المنح والدعوات."
      },
      "highlights": [
        {
          "en": "Hidden tiers are visible to their holders, and staff can still manage grants and invitations.",
          "ar": "تظهر المستويات المخفية لأصحابها، ويمكن للمشرفين الاستمرار في إدارة المنح والدعوات.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Hidden tiers are visible to their holders, and staff can still manage grants and invitations.",
        "ar": "تظهر المستويات المخفية لأصحابها، ويمكن للمشرفين الاستمرار في إدارة المنح والدعوات."
      },
      "highlights": [
        {
          "en": "Hidden tiers are visible to their holders, and staff can still manage grants and invitations.",
          "ar": "تظهر المستويات المخفية لأصحابها، ويمكن للمشرفين الاستمرار في إدارة المنح والدعوات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.19.6": {
    "admin": {
      "summary": {
        "en": "Manage tier names and descriptions in both languages, and choose the tier an invitation will grant.",
        "ar": "يمكنك إدارة أسماء المستويات وأوصافها باللغتين واختيار المستوى الذي تمنحه الدعوة."
      },
      "highlights": [
        {
          "en": "Manage tier names and descriptions in both languages, and choose the tier an invitation will grant.",
          "ar": "يمكنك إدارة أسماء المستويات وأوصافها باللغتين واختيار المستوى الذي تمنحه الدعوة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.19.4": {
    "site": {
      "summary": {
        "en": "Studio analytics shows where viewers watched, including app or website, device, country and campaign.",
        "ar": "توضح إحصاءات الاستوديو أين شاهد الجمهور، بما في ذلك التطبيق أو الموقع والجهاز والدولة والحملة."
      },
      "highlights": [
        {
          "en": "Studio analytics shows where viewers watched, including app or website, device, country and campaign.",
          "ar": "توضح إحصاءات الاستوديو أين شاهد الجمهور، بما في ذلك التطبيق أو الموقع والجهاز والدولة والحملة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Manage payments, subscriptions and refunds from dedicated pages, with an option to undo payment changes.",
        "ar": "يمكنك إدارة المدفوعات والاشتراكات والمبالغ المستردة من صفحات مخصصة، مع خيار التراجع عن تغييرات المدفوعات."
      },
      "highlights": [
        {
          "en": "Manage payments, subscriptions and refunds from dedicated pages, with an option to undo payment changes.",
          "ar": "يمكنك إدارة المدفوعات والاشتراكات والمبالغ المستردة من صفحات مخصصة، مع خيار التراجع عن تغييرات المدفوعات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.19": {
    "site": {
      "summary": {
        "en": "Invited creators see a welcome in Studio. Player controls for unavailable caption and audio features stay hidden.",
        "ar": "يرى المنشئون المدعوون ترحيبًا في الاستوديو. وتبقى أزرار الترجمة والصوت غير المتاحة مخفية في المشغّل."
      },
      "highlights": [
        {
          "en": "Invited creators see a welcome in Studio. Player controls for unavailable caption and audio features stay hidden.",
          "ar": "يرى المنشئون المدعوون ترحيبًا في الاستوديو. وتبقى أزرار الترجمة والصوت غير المتاحة مخفية في المشغّل.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Error investigation can show where a request came from and retrieve logs for matching paths.",
        "ar": "يمكن أثناء مراجعة الأخطاء معرفة مصدر الطلب والاطّلاع على سجلات المسارات المطابقة."
      },
      "highlights": [
        {
          "en": "Error investigation can show where a request came from and retrieve logs for matching paths.",
          "ar": "يمكن أثناء مراجعة الأخطاء معرفة مصدر الطلب والاطّلاع على سجلات المسارات المطابقة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.18.4": {
    "site": {
      "summary": {
        "en": "Studio hides Live on channels where it is disabled, and Status hides email subscription when it is unavailable.",
        "ar": "يخفي الاستوديو قسم البث المباشر في القنوات التي عطّلته، وتخفي صفحة الحالة الاشتراك بالبريد عند عدم توفره."
      },
      "highlights": [
        {
          "en": "Studio hides Live on channels where it is disabled, and Status hides email subscription when it is unavailable.",
          "ar": "يخفي الاستوديو قسم البث المباشر في القنوات التي عطّلته، وتخفي صفحة الحالة الاشتراك بالبريد عند عدم توفره.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "The contact inbox supports assignment, bulk actions and undo. Error details show the failed call and its context.",
        "ar": "يدعم صندوق التواصل إسناد الرسائل والإجراءات الجماعية والتراجع. وتعرض تفاصيل الخطأ الطلب الذي تعذّر وسياقه."
      },
      "highlights": [
        {
          "en": "The contact inbox supports assignment, bulk actions and undo. Error details show the failed call and its context.",
          "ar": "يدعم صندوق التواصل إسناد الرسائل والإجراءات الجماعية والتراجع. وتعرض تفاصيل الخطأ الطلب الذي تعذّر وسياقه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.18.3": {
    "site": {
      "summary": {
        "en": "Preview social posts for each connected network in Studio and see whether a connection succeeded.",
        "ar": "يمكنك معاينة المنشورات لكل شبكة متصلة في الاستوديو ومعرفة ما إذا نجح الاتصال بها."
      },
      "highlights": [
        {
          "en": "Preview social posts for each connected network in Studio and see whether a connection succeeded.",
          "ar": "يمكنك معاينة المنشورات لكل شبكة متصلة في الاستوديو ومعرفة ما إذا نجح الاتصال بها.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Videos Admin has settings for social posting and creator invitation emails.",
        "ar": "تضم لوحة الإدارة إعدادات النشر على الشبكات الاجتماعية ورسائل دعوة المنشئين."
      },
      "highlights": [
        {
          "en": "Videos Admin has settings for social posting and creator invitation emails.",
          "ar": "تضم لوحة الإدارة إعدادات النشر على الشبكات الاجتماعية ورسائل دعوة المنشئين.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.18.2": {
    "site": {
      "summary": {
        "en": "Arabic counts use a consistent format across apps.",
        "ar": "تُعرض الأعداد والمعدودات العربية بطريقة موحدة في التطبيقات."
      },
      "highlights": [
        {
          "en": "Arabic counts use a consistent format across apps.",
          "ar": "تُعرض الأعداد والمعدودات العربية بطريقة موحدة في التطبيقات.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Error reports capture the failed service call, queue job and steps leading up to the error.",
        "ar": "تسجل بلاغات الأخطاء طلب الخدمة الذي تعذّر والمهمة المرتبطة به والخطوات التي سبقته."
      },
      "highlights": [
        {
          "en": "Error reports capture the failed service call, queue job and steps leading up to the error.",
          "ar": "تسجل بلاغات الأخطاء طلب الخدمة الذي تعذّر والمهمة المرتبطة به والخطوات التي سبقته.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.18": {
    "admin": {
      "summary": {
        "en": "Staff can edit the system email that invites a creator.",
        "ar": "يمكن للمشرفين تعديل رسالة النظام التي تدعو منشئًا للانضمام."
      },
      "highlights": [
        {
          "en": "Staff can edit the system email that invites a creator.",
          "ar": "يمكن للمشرفين تعديل رسالة النظام التي تدعو منشئًا للانضمام.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.16.2": {
    "site": {
      "summary": {
        "en": "Numbers, dates and amounts use consistent locale formatting, including Arabic digits and currency names.",
        "ar": "تُعرض الأعداد والتواريخ والمبالغ بتنسيق موحّد بحسب اللغة، بما في ذلك الأرقام العربية وأسماء العملات."
      },
      "highlights": [
        {
          "en": "Numbers, dates and amounts use consistent locale formatting, including Arabic digits and currency names.",
          "ar": "تُعرض الأعداد والتواريخ والمبالغ بتنسيق موحّد بحسب اللغة، بما في ذلك الأرقام العربية وأسماء العملات.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Numbers, dates and amounts use consistent locale formatting, including Arabic digits and currency names.",
        "ar": "تُعرض الأعداد والتواريخ والمبالغ بتنسيق موحّد بحسب اللغة، بما في ذلك الأرقام العربية وأسماء العملات."
      },
      "highlights": [
        {
          "en": "Numbers, dates and amounts use consistent locale formatting, including Arabic digits and currency names.",
          "ar": "تُعرض الأعداد والتواريخ والمبالغ بتنسيق موحّد بحسب اللغة، بما في ذلك الأرقام العربية وأسماء العملات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.16": {
    "site": {
      "summary": {
        "en": "The player hides Qur’an text temporarily when the source copy is unavailable.",
        "ar": "يخفي المشغّل نص القرآن مؤقتًا عند تعذّر الوصول إلى النسخة المعتمدة."
      },
      "highlights": [
        {
          "en": "The player hides Qur’an text temporarily when the source copy is unavailable.",
          "ar": "يخفي المشغّل نص القرآن مؤقتًا عند تعذّر الوصول إلى النسخة المعتمدة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Bilingual fields in Admin flag missing translations and let staff request a translation from the form.",
        "ar": "تشير الحقول ثنائية اللغة في لوحة الإدارة إلى الترجمة الناقصة وتتيح للمشرف طلب ترجمتها من الحقل."
      },
      "highlights": [
        {
          "en": "Bilingual fields in Admin flag missing translations and let staff request a translation from the form.",
          "ar": "تشير الحقول ثنائية اللغة في لوحة الإدارة إلى الترجمة الناقصة وتتيح للمشرف طلب ترجمتها من الحقل.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.14.7": {
    "site": {
      "summary": {
        "en": "Studio supports review and moderation of comments, alongside work to move existing videos from YouTube.",
        "ar": "يدعم الاستوديو مراجعة التعليقات والإشراف عليها، إلى جانب دعم نقل المرئيات الموجودة من يوتيوب."
      },
      "highlights": [
        {
          "en": "Studio supports review and moderation of comments, alongside work to move existing videos from YouTube.",
          "ar": "يدعم الاستوديو مراجعة التعليقات والإشراف عليها، إلى جانب دعم نقل المرئيات الموجودة من يوتيوب.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Configure YouTube imports and mobile app settings in Videos Admin.",
        "ar": "يمكنك ضبط استيراد يوتيوب وإعدادات تطبيقات الجوال من لوحة الإدارة."
      },
      "highlights": [
        {
          "en": "Configure YouTube imports and mobile app settings in Videos Admin.",
          "ar": "يمكنك ضبط استيراد يوتيوب وإعدادات تطبيقات الجوال من لوحة الإدارة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.14.6": {
    "site": {
      "summary": {
        "en": "Turn on browser notifications from notification settings. Channel roles govern who can moderate community and live content.",
        "ar": "يمكنك تشغيل إشعارات المتصفح من إعدادات الإشعارات. وتحدد أدوار القناة من يمكنه الإشراف على محتوى المجتمع والبث المباشر."
      },
      "highlights": [
        {
          "en": "Turn on browser notifications from notification settings. Channel roles govern who can moderate community and live content.",
          "ar": "يمكنك تشغيل إشعارات المتصفح من إعدادات الإشعارات. وتحدد أدوار القناة من يمكنه الإشراف على محتوى المجتمع والبث المباشر.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Video providers have a dedicated settings page, and Delivery focuses on analytics.",
        "ar": "أصبح لمزودي المرئيات صفحة إعدادات مستقلة، وتركّز صفحة التسليم على الإحصاءات."
      },
      "highlights": [
        {
          "en": "Video providers have a dedicated settings page, and Delivery focuses on analytics.",
          "ar": "أصبح لمزودي المرئيات صفحة إعدادات مستقلة، وتركّز صفحة التسليم على الإحصاءات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.14.5": {
    "site": {
      "summary": {
        "en": "The public About page uses the content published by the site editors.",
        "ar": "تعرض صفحة التعريف العامة المحتوى الذي ينشره محررو الموقع."
      },
      "highlights": [
        {
          "en": "The public About page uses the content published by the site editors.",
          "ar": "تعرض صفحة التعريف العامة المحتوى الذي ينشره محررو الموقع.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Tiers has its own navigation entry, and creator management is part of Users.",
        "ar": "أصبحت للمستويات وصلة مستقلة في القائمة، وأصبحت إدارة المنشئين ضمن صفحة المستخدمين."
      },
      "highlights": [
        {
          "en": "Tiers has its own navigation entry, and creator management is part of Users.",
          "ar": "أصبحت للمستويات وصلة مستقلة في القائمة، وأصبحت إدارة المنشئين ضمن صفحة المستخدمين.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.14.4": {
    "admin": {
      "summary": {
        "en": "Review-alert settings include a staff rota, escalation and a list of registered staff devices.",
        "ar": "تشمل إعدادات تنبيهات المراجعة جدول المناوبات والتصعيد وقائمة أجهزة المشرفين المسجلة."
      },
      "highlights": [
        {
          "en": "Review-alert settings include a staff rota, escalation and a list of registered staff devices.",
          "ar": "تشمل إعدادات تنبيهات المراجعة جدول المناوبات والتصعيد وقائمة أجهزة المشرفين المسجلة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.14.3": {
    "site": {
      "summary": {
        "en": "The player tries another available source when playback fails.",
        "ar": "يجرّب المشغّل مصدرًا آخر متاحًا عندما تتعذّر المشاهدة."
      },
      "highlights": [
        {
          "en": "The player tries another available source when playback fails.",
          "ar": "يجرّب المشغّل مصدرًا آخر متاحًا عندما تتعذّر المشاهدة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Staff can manage playback sources by video and handle child safety cases in Videos Admin.",
        "ar": "يمكن للمشرفين إدارة مصادر التشغيل لكل مرئي والتعامل مع حالات سلامة الأطفال من لوحة الإدارة."
      },
      "highlights": [
        {
          "en": "Choose a preferred playback source for an individual video.",
          "ar": "اختر مصدر التشغيل المفضّل لكل مرئي على حدة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.14": {
    "site": {
      "summary": {
        "en": "Request a transcription for a video and use a reviewed transcript as a draft caption track.",
        "ar": "يمكنك طلب تفريغ لمرئي واستخدام النص المراجع مسودةً لمسار الترجمة."
      },
      "highlights": [
        {
          "en": "Request a transcription for a video and use a reviewed transcript as a draft caption track.",
          "ar": "يمكنك طلب تفريغ لمرئي واستخدام النص المراجع مسودةً لمسار الترجمة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Manage caption minutes by creator tier and grant additional minutes when needed.",
        "ar": "يمكنك إدارة دقائق الترجمة بحسب مستوى المنشئ ومنح دقائق إضافية عند الحاجة."
      },
      "highlights": [
        {
          "en": "Manage caption minutes by creator tier and grant additional minutes when needed.",
          "ar": "يمكنك إدارة دقائق الترجمة بحسب مستوى المنشئ ومنح دقائق إضافية عند الحاجة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.13.11": {
    "admin": {
      "summary": {
        "en": "Reviews exclude Qur’an recitation from violence and hate scoring. Test environments only accept test domains.",
        "ar": "تستثني المراجعة تلاوة القرآن من تقييم العنف والكراهية، ولا تقبل بيئات الاختبار إلا نطاقات الاختبار."
      },
      "highlights": [
        {
          "en": "Reviews exclude Qur’an recitation from violence and hate scoring. Test environments only accept test domains.",
          "ar": "تستثني المراجعة تلاوة القرآن من تقييم العنف والكراهية، ولا تقبل بيئات الاختبار إلا نطاقات الاختبار.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.13.10": {
    "site": {
      "summary": {
        "en": "Site owners can manage pages, home layout and redirects in Studio.",
        "ar": "يمكن لمالكي المواقع إدارة الصفحات وتنسيق الصفحة الرئيسية وعمليات إعادة التوجيه في الاستوديو."
      },
      "highlights": [
        {
          "en": "Site owners can manage pages, home layout and redirects in Studio.",
          "ar": "يمكن لمالكي المواقع إدارة الصفحات وتنسيق الصفحة الرئيسية وعمليات إعادة التوجيه في الاستوديو.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Staff can use passkeys, and recordings of live streams can be reviewed after a stream ends.",
        "ar": "يمكن للمشرفين استخدام مفاتيح المرور، ويمكن مراجعة تسجيلات البث بعد انتهائه."
      },
      "highlights": [
        {
          "en": "Staff can use passkeys, and recordings of live streams can be reviewed after a stream ends.",
          "ar": "يمكن للمشرفين استخدام مفاتيح المرور، ويمكن مراجعة تسجيلات البث بعد انتهائه.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.13.9": {
    "site": {
      "summary": {
        "en": "Help pages and an identity tour guide you around the site. Scholar sites can use their own domains.",
        "ar": "تساعدك صفحات المساعدة والجولة التعريفية بالهوية على استخدام الموقع. ويمكن لمواقع العلماء استخدام نطاقاتها الخاصة."
      },
      "highlights": [
        {
          "en": "Help pages and an identity tour guide you around the site. Scholar sites can use their own domains.",
          "ar": "تساعدك صفحات المساعدة والجولة التعريفية بالهوية على استخدام الموقع. ويمكن لمواقع العلماء استخدام نطاقاتها الخاصة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Manage abuse protection in Videos Admin and configure custom domains for scholar sites.",
        "ar": "يمكنك إدارة الحماية من إساءة الاستخدام وضبط نطاقات مواقع العلماء من لوحة الإدارة."
      },
      "highlights": [
        {
          "en": "Manage abuse protection in Videos Admin and configure custom domains for scholar sites.",
          "ar": "يمكنك إدارة الحماية من إساءة الاستخدام وضبط نطاقات مواقع العلماء من لوحة الإدارة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.13.4": {
    "site": {
      "summary": {
        "en": "Studio supports unlisted videos, and theme menus stay inside the screen. The Library is now called You.",
        "ar": "يدعم الاستوديو المرئيات غير المدرجة، وتبقى قوائم المظهر ضمن حدود الشاشة. وأصبح اسم المكتبة «أنت»."
      },
      "highlights": [
        {
          "en": "Studio supports unlisted videos, and theme menus stay inside the screen. The Library is now called You.",
          "ar": "يدعم الاستوديو المرئيات غير المدرجة، وتبقى قوائم المظهر ضمن حدود الشاشة. وأصبح اسم المكتبة «أنت».",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Visit analytics reports landing pages and referral sources without requiring cookies.",
        "ar": "تعرض إحصاءات الزيارات صفحات الوصول ومصادر الإحالة دون الحاجة إلى ملفات تعريف الارتباط."
      },
      "highlights": [
        {
          "en": "Visit analytics reports landing pages and referral sources without requiring cookies.",
          "ar": "تعرض إحصاءات الزيارات صفحات الوصول ومصادر الإحالة دون الحاجة إلى ملفات تعريف الارتباط.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.13": {
    "site": {
      "summary": {
        "en": "The watch page can move directly to the next video, with the player staying visible on phones.",
        "ar": "تنتقل صفحة المشاهدة مباشرة إلى المرئي التالي، ويظل المشغّل ظاهرًا على الهاتف."
      },
      "highlights": [
        {
          "en": "The watch page can move directly to the next video, with the player staying visible on phones.",
          "ar": "تنتقل صفحة المشاهدة مباشرة إلى المرئي التالي، ويظل المشغّل ظاهرًا على الهاتف.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "The Fawanees theme gives controls solid backgrounds, and account menus offer signing out of one account or all accounts.",
        "ar": "يمنح مظهر الفوانيس عناصر التحكم خلفيات مصمتة، وتتيح قائمة الحساب الخروج من حساب واحد أو من جميع الحسابات."
      },
      "highlights": [
        {
          "en": "The Fawanees theme gives controls solid backgrounds, and account menus offer signing out of one account or all accounts.",
          "ar": "يمنح مظهر الفوانيس عناصر التحكم خلفيات مصمتة، وتتيح قائمة الحساب الخروج من حساب واحد أو من جميع الحسابات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.12.12": {
    "site": {
      "summary": {
        "en": "The public timeline can load short videos and their playback information.",
        "ar": "يمكن للخط الزمني العام عرض المرئيات القصيرة وبيانات تشغيلها."
      },
      "highlights": [
        {
          "en": "The public timeline can load short videos and their playback information.",
          "ar": "يمكن للخط الزمني العام عرض المرئيات القصيرة وبيانات تشغيلها.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.12.10": {
    "site": {
      "summary": {
        "en": "Autoplay follows numbered series in order and offers related videos when a video ends.",
        "ar": "يتابع التشغيل التلقائي السلاسل المرقمة بالترتيب ويقترح مرئيات ذات صلة عند نهاية المشاهدة."
      },
      "highlights": [
        {
          "en": "Autoplay follows numbered series in order and offers related videos when a video ends.",
          "ar": "يتابع التشغيل التلقائي السلاسل المرقمة بالترتيب ويقترح مرئيات ذات صلة عند نهاية المشاهدة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.12.9": {
    "site": {
      "summary": {
        "en": "Playlist embeds follow the saved video order, and Studio can start live streams.",
        "ar": "تشغّل تضمينات قوائم التشغيل المرئيات بالترتيب المحفوظ، ويتيح الاستوديو بدء البث المباشر."
      },
      "highlights": [
        {
          "en": "Playlist embeds follow the saved video order, and Studio can start live streams.",
          "ar": "تشغّل تضمينات قوائم التشغيل المرئيات بالترتيب المحفوظ، ويتيح الاستوديو بدء البث المباشر.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "The Live streaming page brings together routing, providers, sessions and comparisons.",
        "ar": "تجمع صفحة البث المباشر إعدادات التوجيه والمزودين والجلسات والمقارنات."
      },
      "highlights": [
        {
          "en": "The Live streaming page brings together routing, providers, sessions and comparisons.",
          "ar": "تجمع صفحة البث المباشر إعدادات التوجيه والمزودين والجلسات والمقارنات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.12.3": {
    "admin": {
      "summary": {
        "en": "Operations shows platform analytics by environment, and Delivery updates live when a connection is available.",
        "ar": "تعرض العمليات إحصاءات المنصة بحسب البيئة، ويُحدّث التسليم مباشرة عندما يكون الاتصال متاحًا."
      },
      "highlights": [
        {
          "en": "Operations shows platform analytics by environment, and Delivery updates live when a connection is available.",
          "ar": "تعرض العمليات إحصاءات المنصة بحسب البيئة، ويُحدّث التسليم مباشرة عندما يكون الاتصال متاحًا.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.12": {
    "site": {
      "summary": {
        "en": "Playback can try a second delivery provider when the first one fails.",
        "ar": "يمكن للمشغّل تجربة مزود تسليم آخر عند تعذّر التشغيل من المزود الأول."
      },
      "highlights": [
        {
          "en": "Playback can try a second delivery provider when the first one fails.",
          "ar": "يمكن للمشغّل تجربة مزود تسليم آخر عند تعذّر التشغيل من المزود الأول.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Delivery compares the two providers, including daily cost inputs and playback measurements.",
        "ar": "تقارن صفحة التسليم بين المزودين، بما في ذلك بيانات التكلفة اليومية وقياسات التشغيل."
      },
      "highlights": [
        {
          "en": "Delivery compares the two providers, including daily cost inputs and playback measurements.",
          "ar": "تقارن صفحة التسليم بين المزودين، بما في ذلك بيانات التكلفة اليومية وقياسات التشغيل.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.11.4": {
    "site": {
      "summary": {
        "en": "In Studio, edit several videos at once, set common details while uploading and recover videos from the trash.",
        "ar": "يمكنك في الاستوديو تعديل عدة مرئيات دفعة واحدة وضبط بيانات مشتركة أثناء الرفع واستعادة المرئيات من المهملات."
      },
      "highlights": [
        {
          "en": "In Studio, edit several videos at once, set common details while uploading and recover videos from the trash.",
          "ar": "يمكنك في الاستوديو تعديل عدة مرئيات دفعة واحدة وضبط بيانات مشتركة أثناء الرفع واستعادة المرئيات من المهملات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.08.5": {
    "site": {
      "summary": {
        "en": "Revoked sign-ins lose access, and native apps can register devices for push notifications.",
        "ar": "تفقد جلسات الدخول الملغاة صلاحية الوصول، ويمكن للتطبيقات الأصلية تسجيل الأجهزة لتلقي الإشعارات."
      },
      "highlights": [
        {
          "en": "Revoked sign-ins lose access, and native apps can register devices for push notifications.",
          "ar": "تفقد جلسات الدخول الملغاة صلاحية الوصول، ويمكن للتطبيقات الأصلية تسجيل الأجهزة لتلقي الإشعارات.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Revoked sign-ins lose access, and native apps can register devices for push notifications.",
        "ar": "تفقد جلسات الدخول الملغاة صلاحية الوصول، ويمكن للتطبيقات الأصلية تسجيل الأجهزة لتلقي الإشعارات."
      },
      "highlights": [
        {
          "en": "Revoked sign-ins lose access, and native apps can register devices for push notifications.",
          "ar": "تفقد جلسات الدخول الملغاة صلاحية الوصول، ويمكن للتطبيقات الأصلية تسجيل الأجهزة لتلقي الإشعارات.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.08.4": {
    "site": {
      "summary": {
        "en": "Native apps can sync watch progress, and creators can edit visibility, categories and tags in bulk.",
        "ar": "يمكن للتطبيقات الأصلية مزامنة موضع المشاهدة، ويمكن للمنشئين تعديل الظهور والتصنيفات والوسوم دفعة واحدة."
      },
      "highlights": [
        {
          "en": "Native apps can sync watch progress, and creators can edit visibility, categories and tags in bulk.",
          "ar": "يمكن للتطبيقات الأصلية مزامنة موضع المشاهدة، ويمكن للمنشئين تعديل الظهور والتصنيفات والوسوم دفعة واحدة.",
          "kind": "improved"
        }
      ]
    },
    "admin": {
      "summary": {
        "en": "Review automated moderation results in a dedicated queue with bilingual settings.",
        "ar": "يمكنك مراجعة نتائج الإشراف الآلي في قائمة مخصصة بإعدادات ثنائية اللغة."
      },
      "highlights": [
        {
          "en": "Review automated moderation results in a dedicated queue with bilingual settings.",
          "ar": "يمكنك مراجعة نتائج الإشراف الآلي في قائمة مخصصة بإعدادات ثنائية اللغة.",
          "kind": "improved"
        }
      ]
    }
  },
  "v2026.11.08.3": {
    "site": {
      "summary": {
        "en": "The release checks verify that watching a video records it in history.",
        "ar": "تتحقق اختبارات الإصدار من تسجيل المرئي في السجل بعد مشاهدته."
      },
      "highlights": [
        {
          "en": "The release checks verify that watching a video records it in history.",
          "ar": "تتحقق اختبارات الإصدار من تسجيل المرئي في السجل بعد مشاهدته.",
          "kind": "improved"
        }
      ]
    }
  }
};
