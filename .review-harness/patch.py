"""Scratch-only patches for the review-frame capture (never merged).

- stack.ts: the Auth admin reaches admin-api's Translate (VIDEOS_ADMIN_API_URL); the CMS uses the
  local Workers AI mock (AI_MOCK_URL, honoured only when ENVIRONMENT=local).
- fake-external.ts: the fake Bunny CDN serves a title card per video when one exists.
- processor FixtureTranslator: known phrases come back as natural text (frames read like real use);
  anything else keeps the fixture text. Still never a model.
"""
import re
import sys

def patch(path, old, new, count=1):
    s = open(path, encoding="utf-8").read()
    if s.count(old) != count:
        sys.exit(f"patch.py: {path}: expected {count} of {old[:60]!r}, found {s.count(old)}")
    open(path, "w", encoding="utf-8").write(s.replace(old, new))
    print("patched", path)

patch("scripts/local-stack/stack.ts",
      "vars: { AUTH_SERVER_URL: url('auth'), APP_URL: url('auth-admin'), ADMIN_CLIENT_ID: AUTH_ADMIN_CLIENT_ID,",
      "vars: { VIDEOS_ADMIN_API_URL: url('admin-api'), AUTH_SERVER_URL: url('auth'), APP_URL: url('auth-admin'), ADMIN_CLIENT_ID: AUTH_ADMIN_CLIENT_ID,")
patch("scripts/local-stack/stack.ts",
      "      ENVIRONMENT: 'local',\n      PUBLIC_URL: url('cms'),",
      "      ENVIRONMENT: 'local',\n      AI_MOCK_URL: 'http://127.0.0.1:8798',\n      PUBLIC_URL: url('cms'),")
patch("scripts/local-stack/fake-external.ts",
      "if (/^thumbnail(_\\d+)?\\.jpg$/.test(file) || file === 'preview.webp') return send(readFileSync(THUMBNAIL), 'image/jpeg');",
      "if (/^thumbnail(_\\d+)?\\.jpg$/.test(file) || file === 'preview.webp') { let card: Buffer; try { card = readFileSync(`/tmp/title-cards/${guid}.jpg`); } catch { card = readFileSync(THUMBNAIL); } return send(card, 'image/jpeg'); }")

KNOWN = {
    "Family": "الأسرة",
    "Ramadan timetable and nightly lessons": "جدول رمضان والدروس الليلية",
    "Assalamu alaykum. The Ramadan timetable is ready, with the nightly lessons after taraweeh.": "السلام عليكم. جدول رمضان جاهز، ومعه الدروس الليلية بعد التراويح.",
    "Quran Recitations": "تلاوات القرآن",
    "Masjid Display": "شاشة المسجد",
    "Masjid display": "شاشة المسجد",
    "CMS": "إدارة المحتوى",
    "Mobile Application": "تطبيق الجوال",
    "Mobile App": "تطبيق الجوال",
    "Admin Tools": "أدوات الإدارة",
    "Admin Tools (desktop)": "أدوات الإدارة (سطح المكتب)",
    "Community Events": "فعاليات المجتمع",
    "Introduction to Tafsir": "مقدمة في التفسير",
}
known_ts = "const REVIEW_KNOWN: Record<string, string> = " + repr(KNOWN).replace("'", '"') + ";\n"
patch("apps/processor/src/captions/translator.ts",
      "/** Deterministic target-script text per item, tokens kept in order (tests and the local stack). */\nexport class FixtureTranslator implements Translator {",
      known_ts + "/** Deterministic target-script text per item, tokens kept in order (tests and the local stack). */\nexport class FixtureTranslator implements Translator {")
patch("apps/processor/src/captions/translator.ts",
      "      const words = item.text.replace(/⟦Q\\d+⟧/g, '').trim();\n",
      "      const words = item.text.replace(/⟦Q\\d+⟧/g, '').trim();\n      if (arabic && REVIEW_KNOWN[words]) return { id: item.id, text: REVIEW_KNOWN[words] };\n      const back = Object.entries(REVIEW_KNOWN).find(([, ar]) => ar === words);\n      if (!arabic && back) return { id: item.id, text: back[0] };\n")

# Seeded fixtures read like a real site in the frames (titles and channel names only)
import re as _re
p = "apps/web/e2e/seed/seed-config.ts"
s = open(p, encoding="utf-8").read()
s = _re.sub(r"title: 'QA (?:Lecture|Nasheed) \d+ — ([^']*?)(?: \((?:Sample|Scheduled)\))?'", r"title: '\1'", s)
s = _re.sub(r"titleAr: '(?:محاضرة|نشيد) اختبار [٠-٩]+ — ([^']*?)(?: \((?:نموذج|مجدولة)\))?'", r"titleAr: '\1'", s)
s = s.replace("'Al Ummah Now QA — Lectures'", "'Masjid an-Nur'").replace("'QA Nasheeds'", "'Nasheed House'").replace("'QA Viewer Channel'", "'Family Corner'")
open(p, "w", encoding="utf-8").write(s)
print("patched", p)
