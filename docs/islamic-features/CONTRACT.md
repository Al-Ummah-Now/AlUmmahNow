# Islamic features: the contract for every app

Prayer times, Qibla, the Hijri date, Ramadan mode and pausing at prayer time. The website and the API are the reference; Desktop, Android, Apple and TV follow this file. Known answers are in [`test-vectors.json`](test-vectors.json); check your app against them.

Owner decisions: optional for every viewer, **off until the viewer turns the master switch on** (2026-12-20). Times are **calculated by our own API**, not fetched from an outside service (2026-12-20; this replaces E21-D1's AlAdhan proxy).

## 1. When anything shows

A feature shows only when all of these are true. Otherwise render nothing: no empty box, no hint.

1. Its admin switch is on: `prayerTimes`, `qibla`, `hijriCalendar`, `ramadanMode` from `GET /api/me/features`. All are off by default. `ramadanMode` needs `prayerTimes` and `hijriCalendar`.
2. The viewer's master switch `enabled` is true.
3. The viewer's own switch for it is on.
4. Prayer times and Qibla also need a chosen city.

The settings row "Islamic features" shows while any of the four admin switches is on.

## 2. Settings

| Field | Values | Default | Where it lives |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | account, or device when signed out |
| `cityId` | catalogue id (GeoNames, as a string) or `null` | `null` | same |
| `calculationMethod` | `'auto'` or a method id (section 5) | `'auto'` | same |
| `asrMethod` | `'standard'`, `'hanafi'` | `'standard'` | same |
| `qiblaEnabled` | boolean | `true` | same |
| `hijriEnabled` | boolean | `true` | same |
| `hijriShiftDays` | -2 to 2 | `0` | same |
| `ramadanMode` | boolean | `true` | same |
| `adjustmentsMinutes`, `jumuahReminder` | | zeros, `false` | stored, no screen yet: do not use |
| pause at prayer time | boolean | `false` | **device only, never sent** |
| reminders | a boolean for each of the five prayers | all `false` | **device only, never sent** |

`GET /api/profile/islamic` (bearer token) answers the fields above with `version` and `updatedAt`. `PUT` takes `version` and only the fields that changed. If another device saved meanwhile it answers `409` with the stored settings in `current`: take `current.version`, send your change again once.

- **Signed out:** keep everything on the device. Send nothing.
- **Signed in:** the account's settings win. The device's own are left alone and come back after signing out.
- **An account that never saved any** (`version: 0`) takes the device's settings once, if the master switch is on there.
- **Account change:** show nothing until it is known whose settings these are. Remove the last account's copy.
- **A change that was not saved** goes back to what the account has, and the screen says so.

## 3. Location

- The viewer searches for a city, or asks for the nearest one. Both run **on the device** over the catalogue.
- Coordinates are used once and dropped. Never store, send or log them. Never send what was typed.
- The only location value that leaves the device is the chosen city's id.

## 4. API

Everything here except the profile is anonymous: **send no token, cookie, coordinates or user id.** All answer `404 feature_off` while their switch is off. `/api/v1/...` is the same as `/api/...`.

| Request | Answer |
| --- | --- |
| `GET /api/v1/prayer-cities` | `text/plain`, one city per line, tab-separated, most people first: id, latitude, longitude, country, time zone, name, Arabic name (may be empty). Where another city in the country has the same name, two more: region and Arabic region (may be empty); show them, "Alexandria, Virginia, United States". About 34,300 cities, 0.8 MB compressed, with an `ETag`. Read it only when the person opens the search. |
| `GET /api/v1/prayer-cities/lookup?id=360630` | `{ data: { city, defaultMethod } }`. For a device that only knows the saved id. |
| `GET /api/v1/prayer-times?city=360630&month=2026-12&method=auto&asr=standard` | One month, see below. Last month to 12 months ahead. |
| `GET /api/v1/hijri?month=2026-12` | `{ data: { days: [{ date, hijri }] } }`, January 1900 to December 2076. |
| `GET /api/v1/islamic/season?date=2027-02-10` | `{ data: { season } }`, `null` outside a published season. `season.videos` are ready cards (public videos only, at most 24). |

```json
{
  "success": true,
  "data": {
    "city": { "id": "360630", "name": "Cairo", "nameAr": "القاهرة", "country": "EG", "timeZone": "Africa/Cairo", "latitude": 30.0626, "longitude": 31.2497 },
    "month": "2026-12",
    "method": 5,
    "asr": "standard",
    "provider": "calculated",
    "hijriSource": "UAQ",
    "stale": false,
    "fetchedAt": "2026-12-20T20:00:00.000Z",
    "days": [
      {
        "date": "2026-12-01",
        "times": { "fajr": "2026-12-01T03:01:00.000Z", "sunrise": "…", "dhuhr": "…", "asr": "…", "maghrib": "…", "isha": "…" },
        "hijri": { "day": 21, "month": 6, "year": 1448 }
      }
    ],
    "credits": { "provider": null, "hijri": { "name": { "en": "Umm al-Qura calendar", "ar": "تقويم أم القرى" }, "url": null }, "cities": { "name": "GeoNames", "url": "https://www.geonames.org/", "license": "CC BY 4.0" } }
  }
}
```

- Times are UTC instants. Show them in **the city's** time zone, not the device's. Clock changes are then right by themselves.
- `date` is the calendar day in the city. Isha can fall after midnight, so look for the next prayer in yesterday, today and tomorrow.
- `credits.provider` is `null` while we calculate. If it is not, show "Times by {name}" with its link.
- Show "Cities from GeoNames" with a link next to the city search (the licence asks for it).
- A stored month may be used offline until it ends.
- If the times can't be read, say so. Never fill them in.

## 5. Calculation

Done once, by the API (`apps/api-videos/src/lib/prayer/calculated.ts`, on the `adhan` library, MIT). Apps don't calculate times. An app that must work without the API can use Adhan for its platform with exactly these values.

| Id | Method | Fajr | Isha | Minutes added | `auto` in |
| --- | --- | --- | --- | --- | --- |
| 3 | Muslim World League | 18° | 17° | Dhuhr +1 | every country not listed |
| 4 | Umm al-Qura, Makkah | 18.5° | 90 min after Maghrib, 120 in Ramadan | | SA YE |
| 5 | Egyptian General Authority | 19.5° | 17.5° | | EG SD LY SY IQ LB PS |
| 1 | University of Islamic Sciences, Karachi | 18° | 18° | Dhuhr +1 | PK IN BD AF NP LK |
| 2 | Islamic Society of North America | 15° | 15° | Dhuhr +1 | US CA |
| 15 | Moonsighting Committee Worldwide | 18°, by season | 18°, by season | Dhuhr +5, Maghrib +3 | GB |
| 16 | Dubai | 18.2° | 18.2° | Sunrise -3, Dhuhr +3, Asr +1, Maghrib +3 | AE |
| 8 | Gulf Region | 19.5° | 90 min | | BH OM |
| 9 | Kuwait | 18° | 17.5° | | KW |
| 10 | Qatar | 18° | 90 min | | QA |
| 23 | Ministry of Awqaf, Jordan | 18° | 18° | Maghrib +5 | JO |
| 13 | Diyanet, Türkiye | 18° | 17° | Sunrise -7, Dhuhr +5, Asr +4, Maghrib +7 | TR |
| 17 | JAKIM, Malaysia | 18° | 18° | Fajr +2, Dhuhr +3, Asr +2, Maghrib +2, Isha +2 | MY BN |
| 20 | Ministry of Religious Affairs, Indonesia | 20° | 18° | Fajr +3, Sunrise -3, Dhuhr +4, Asr +3, Maghrib +3, Isha +3 | ID |
| 11 | Majlis Ugama Islam Singapura | 20° | 18° | Dhuhr +1, every time rounded up | SG |
| 21 | Morocco | 19° | 17° | | MA |
| 19 | Algeria | 18° | 17° | | DZ |
| 18 | Tunisia | 18° | 18° | | TN |
| 12 | Union of Islamic Organisations of France | 12° | 12° | | FR |
| 22 | Islamic Community of Lisbon | 18° | 77 min | Maghrib +3 | PT |
| 14 | Spiritual Administration of Muslims of Russia | 16° | 15° | | RU |
| 7 | Institute of Geophysics, Tehran | 17.7° | 14° | Maghrib at 4.5° | IR |
| 0 | Shia Ithna-Ashari, Leva Institute, Qum | 16° | 14° | Maghrib at 4° | |

An admin can change a country's default (admin-api `PUT /api/content/islamic/prayer-settings`). Always show the method the answer names.

- **Asr:** standard when a shadow is as long as the object plus its noon shadow; Hanafi when twice as long.
- **High latitudes:** Fajr and Isha are kept within a share of the night: a seventh above 48° north or south, half elsewhere. Method 15 uses its own seasonal rule.
- **No sunrise or sunset that day, or a sun too low to time Asr:** the day is calculated at 65° on the same longitude.
- **Cities near the date line:** noon decides the calendar day.
- **Rounding:** to the nearest minute, except method 11.
- **Hijri:** the published Umm al-Qura tables. `hijriShiftDays: 1` shows the Hijri date of the next day, `-1` of the day before. A video's Hijri date follows the video's own date.

Checked against printed timetables: Makkah, Cairo, Istanbul, London, Dubai, Doha, Kuwait City, Singapore, Kuala Lumpur and Jakarta, within the one or two minutes each entry allows. **Not checked against a printed timetable:** methods 0, 1, 2, 3, 7, 8, 12, 14, 18, 19, 21, 22 and 23; their angles are the ones their authorities are known by.

### Qibla

On the device, from the city's coordinates to the Kaaba (21.4225, 39.8262), in degrees clockwise from **true** north:

`atan2(sin(Δλ), cos(φ) · tan(φK) − sin(φ) · cos(Δλ))`, then add 360 and take the remainder by 360.

### Compass

- A phone's compass reads from **magnetic** north. Add the city's declination (east is positive) to get true north: Cairo about +4.8°, New York about -12.5° in December 2026. Check first what your system gives: iOS has both `magneticHeading` and `trueHeading`; on the web, `webkitCompassHeading` and Android's absolute orientation are magnetic. Never add it twice.
- Work the declination out on the device: World Magnetic Model 2025, at sea level, on today's date (`apps/web/src/lib/islamic/magnetic.ts`). NOAA's 100 published values are in the vectors. The model is valid until the end of 2029, then its table must be replaced.
- **Facing** begins within 5° and is kept until 8°. The words "Turn right 40 degrees" go in steps of five.
- Accuracy worse than 25°, or unknown to the sensor: ask for the figure eight. No reading in 2.5 seconds: say there is no compass and give the number.
- Offer it only on a phone or tablet, and read the sensor only while it is open.

## 6. Screens

- **Settings → Islamic features:** master switch, then city, calculation method, Asr, pause, Qibla, Hijri date (and its adjustment), Ramadan mode.
- **Home strip:** prayer and time, how long until it, city. Opens the prayer page.
- **Prayer page:** six times, the next one marked, the Hijri date, the method, the Qibla number.
- **Compass:** full screen, from "Show compass" beside the Qibla number.
- **Reminder:** 10 minutes before each chosen prayer, once, on screen for 30 seconds or until closed. It covers no video, pauses nothing and plays no sound. The website shows it only while a page is open and in view.
- **Ramadan section on Home:** in month 9 of the viewer's Hijri date (after their adjustment), or on the dates of a published Ramadan season. The next iftar (Maghrib) and the next end of suhoor (Fajr), then the season's videos if any. In the last hour before Maghrib, "Iftar in 25 min" stands above that line.
- **Pause at prayer time:** pauses once, within ten minutes of a prayer's time beginning. "Resume later" keeps it paused and leaves a Resume button. "Keep watching" continues. It never resumes by itself and plays no sound.
- **Hijri date on a video:** after the full date, not on cards.

## 7. Words

The full set is `packages/shared-types/src/i18n-islamic.ts`. Use the same words everywhere.

| | English | Arabic |
| --- | --- | --- |
| Section and master switch | Islamic features | الميزات الإسلامية |
| Page title | Prayer times | مواقيت الصلاة |
| Next prayer badge | Next | التالية |
| Prayers | Fajr, Sunrise, Dhuhr, Asr, Maghrib, Isha | الفجر، الشروق، الظهر، العصر، المغرب، العشاء |
| City | City | المدينة |
| Location | Use my location | استخدم موقعي |
| Under it | Your location stays on this device. We only save the city. | يبقى موقعك على هذا الجهاز. لا نحفظ إلا المدينة. |
| Method | Calculation method | طريقة الحساب |
| Asr | Standard / Hanafi | الجمهور / الحنفي |
| Under Asr | Standard: Shafi'i, Maliki and Hanbali | الجمهور: الشافعي والمالكي والحنبلي |
| Pause | Pause videos at prayer time | إيقاف المرئيات مؤقتًا عند وقت الصلاة |
| Qibla | Qibla | القبلة |
| Hijri | Hijri date | التاريخ الهجري |
| Adjustment | Adjust Hijri date | تعديل التاريخ الهجري |
| Ramadan | Ramadan mode | وضع رمضان |
| Strip | Asr 2:47 PM · in 47 min · Cairo | العصر ٢:٤٧ م، بعد ٤٧ دقيقة، القاهرة |
| Qibla number | 136° from true north | ١٣٦ درجة من الشمال الحقيقي |
| Compass button | Show compass | إظهار البوصلة |
| Compass | Turn right 40 degrees / Turn left 40 degrees | استدر يمينًا ٤٠ درجة / استدر يسارًا ٤٠ درجة |
| Facing | You’re facing the Qibla | أنت الآن باتجاه القبلة |
| Low accuracy | Move your phone in a figure eight | حرّك هاتفك في حلقتين متصلتين كما في الرسم |
| No sensor | This phone has no compass | لا توجد بوصلة في هذا الهاتف |
| Reminders | Prayer reminders | تذكير بالصلاة |
| Reminder | Maghrib in 10 minutes / 5:01 PM, Cairo | المغرب بعد ١٠ دقائق / ٥:٠١ م، القاهرة |
| Before iftar | Iftar in 25 min | الإفطار بعد ٢٥ دقيقة |
| Over a video | Time for Maghrib | حان وقت المغرب |
| Its buttons | Resume later / Keep watching | أكمل لاحقًا / متابعة المشاهدة |
| After it | Resume | استئناف |
| Ramadan line | Iftar 5:01 PM · Suhoor ends 5:12 AM | الإفطار ٥:٠١ م، ينتهي السحور ٥:١٢ ص |
| Under the times | Calculated times, not a mosque announcement. | أوقات محسوبة، وليست إعلانًا من مسجد. |
| Not available | Prayer times can’t be loaded right now. Try again later. | تعذّر تحميل مواقيت الصلاة الآن. حاول لاحقًا. |

Arabic uses Arabic-Indic digits, «،» between parts (never "·"), and the word «درجة» (a degree sign beside Arabic digits reads as «٥»).

## 8. Not built: reminders as system notifications

Push can deliver a message to a browser or app, but these parts are missing:

1. **The choices on the server.** Reminders live on the device. The server would need each person's prayers, city, method and Asr in a table it can search by time (a migration), and the person's agreement to keep them there.
2. **A job that finds who is due** every minute. Live reminders have one per stream; nothing does it per city and person.
3. **A kind of push that is not kept.** Every push today also adds a row to the notification list, and waits up to 24 hours for a device that is off. A prayer reminder must leave no row and expire at the prayer.
4. **A message key** with its words in every app, and a decision on quiet hours.

Apps that can schedule notifications on the device (Android, iOS, Mac, Windows) need none of this: they can schedule the day's reminders themselves.
