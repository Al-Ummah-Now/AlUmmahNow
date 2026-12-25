# Help and the identity tour

Status: built 2026-11-13, owner-approved design (review artifact "Videos Help Guide"). Wiki: AlUmmahNowWiki `guides/help-and-tour.md`.

The videos site explains itself in two ways:

- **Help** at `/[locale]/help`: seven topic pages in English and Arabic, with annotated pictures and three short clips.
- **The identity tour**: five steps over the real header and account menu. They show that you act either as yourself or as a channel, and how to switch.

## Where things are

| What | Where |
|---|---|
| Text (en/ar), topic, picture and clip ids | `packages/shared-types/src/i18n-help.ts` (`t.help`) |
| Pages | `apps/web/src/app/[locale]/help/` and `apps/web/src/components/help/` |
| Styles | `apps/web/src/theme/help.css` (theme tokens only) |
| Tour | `apps/web/src/components/help/IdentityTour.tsx`, mounted once in the app shell |
| "Seen" flag on the account | `GET/PUT /api/profile/onboarding` (`apps/api-videos/src/lib/onboarding.ts`) |
| Pictures and clips | `apps/web/public/help/` and `public/help/clips/`, made by `apps/web/e2e/help-capture/capture.help.ts` |
| Picture workflow | `.github/workflows/help-pictures.yml` |
| Tests | jest: `src/lib/help`, `src/components/help`; E2E: `apps/web/e2e/76-help-tour.spec.ts` (local web suite) |

## Entry points

- Side menu, "More" group: **Help** (the only place: a destination lives in one of header, side menu and account menu, NAV-060).
- Empty states and channel messages: `HelpLink` (subscriptions empty and feed empty, the upload page's "Channel required", Studio without a channel).
- www links to `/[locale]/help` from its footer (AlUmmahNowUI).

## Writing Help text

- A topic has sections, and a section has blocks: `p`, `steps`, `list`, `tip`, `table`, `figure`, `clip` and `tour` (the "Show me" button). Inline text may use `**bold**` and `[link](/path)`. The path is under the page's locale.
- English and Arabic must have the same shape: the same sections, pictures and list lengths. The jest test fails otherwise.
- Use the words shown on screen in each language. Use «مرئي / مرئيات» for video, and «المقاطع القصيرة» for Shorts. Keep the tone of a general content-sharing site.
- **Go live with OBS** (`creating#go-live`) repeats the numbered steps of Studio's Go live page (`t.studio.live.goLive.steps`). Change both together: a jest test compares them.
- An admin can correct a sentence without a deploy through the translation store (`help.*` keys in `overrides`).

## The tour

- **Shown once per account.** The tour is offered when the account's `identityTour` is below `IDENTITY_TOUR_VERSION` (`apps/web/src/lib/help/content.ts`). Finishing it, skipping it or choosing "Not now" stores that version on the account. The stored value only grows. To show a bigger change once more, raise the version.
- **Never in the way.** The tour is not offered on watch, Shorts, Studio, upload, live, embed or sign-in pages, or while a modal dialog is open.
- **Automated browsers.** A browser with `navigator.webdriver` set is never offered the tour. The tour's own spec opts in with `localStorage.setItem('aun-tour-e2e', 'on')`.
- **Opening the menu.** Each step opens the account menu on the view it explains, through `requestAccountMenu` (`apps/web/src/lib/navigation/account-menu-events.ts`). Nothing else opens it: identity is chosen only in the header's Acting as menu, and comment, reply and post composers show only the acting identity's avatar (its accessible name is the identity's name), with no "Commenting as" text and no Switch (owner decision 2026-11-15).
- **Accessibility.** The tour card is a non-modal dialog. Its heading takes focus at each step. It has Back, Next and Skip buttons, and Escape skips. A polite live region announces "Step n of N". The highlighted control is described by the step text, and focus returns to the account button at the end. In Arabic the card sits on the mirrored side. On phones it docks to the bottom of the screen, above the tab bar (never over it). With reduced motion there are no transitions.
- **The card.** A panel like the menus: the site's frosted panel glass (`--aun-glass-*` from `packages/fanous-tokens/surfaces`, the theme's raised surface where those tokens are absent), flat buttons. Its progress dots use the muted text colour, the current one a longer gold pill, so they show on a dark card too.
- **Step 1.** The account button shows who you are acting as (the active channel's logo and name, or your own picture and name), so the text says that, on every device.
- **The upload step.** It is left out when the header has no Upload button: an account without a creator tier, or one acting as itself (Personal) that may not create a channel. Acting as yourself with a tier that allows channels, Upload stays and its page asks for the channel or offers to create one (owner review 2026-11-16).
- **The last step (Help).** On desktop the side rail's Help item is highlighted and the card sits beside it. On phones Help is in the drawer that **More** opens, so More in the tab bar is highlighted and the text says "under More" (`phoneBody`). Between 640 and 1023px the header's menu button (which opens the same drawer) is highlighted.

## Pictures and clips

`capture.help.ts` signs up its own creator on the local stack and makes the content it photographs: two channels, a video, a comment and a post. Every name in that data is generic and fixed. The script then photographs every picture in en/ar × desktop/phone × light/dark, with numbered markers on the controls the text explains (Arabic digits in Arabic). It records the clips on desktop. Everything it made is deleted at the end.

- **On a PR** that changes the text, the script or the workflow, `help-pictures.yml` uploads the `help-pictures` artifact. Commit its contents to `apps/web/public/help`.
- **On every release tag, and by hand with “Push a branch” enabled,** the workflow pushes a branch when pictures change. Open the comparison link in the run summary to review the pictures and create a pull request.
- **Locally,** with the stack running and ffmpeg and Google Chrome installed: `cd apps/web && E2E_ENV=local pnpm exec playwright test -c playwright.help.config.ts`.
- **A jest test** fails when a picture or clip named in the text has no file.

## Finding and watching videos

The **Find your way** and **Language** sections explain the viewer experience in both languages.

- Public video cards and the watch page show the publication date, falling back to the upload date. A positive view count precedes it. Missing values leave no separator. Studio and analytics retain zero counts.
- Once search finishes without results or caption matches, it announces **No results found** and shows the query and spelling advice. **Clear filters** appears for a type, sort or other active filter. Filter-only searches keep the general advice. The optional **New channels** and **Categories** sections use Explore’s existing links and data. Failed searches keep their retry action.
- At the site root, a saved language wins. Otherwise the highest-priority browser language selects Arabic for Arabic locales and English for everything else. A language in the address always takes precedence.
