/**
 * Owner 2026-12-20: "ON ALL PAGES, IF YOU HAVE SAVE UNDER A SECTION THEN THAT IS THE END OF THAT PAGE." Every Studio and
 * settings page ends at its one Save. The check reads the source (scripts/ui/save-ends-page.cjs, its own tests are in
 * apps/admin-web/test/save-ends-page.test.ts).
 */
import { join } from 'node:path';
import ts from 'typescript';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- shared with admin-web, outside this project
const { checkSaveEndsPage } = require('../../../../scripts/ui/save-ends-page.cjs') as {
  checkSaveEndsPage: (typescript: typeof ts, app: { src: string; oneOffForms: Record<string, string> }) => { violations: string[]; saves: number };
};

/** Submits that are not a page's Save, and why. A new one needs its reason here. */
const oneOffForms: Record<string, string> = {
  'app/[locale]/analytics': 'signs in',
  'app/[locale]/dev/': 'development only',
  'components/Community/CommentForm.tsx': 'posts a comment',
  'components/Community/ReplyForm.tsx': 'posts a reply',
  'components/Header/HeaderParts.tsx': 'search',
  'components/SaveToPlaylist/index.tsx': 'creates a playlist in a popover',
  'components/comment/CommentBody.tsx': 'saves one comment in place',
  'components/common/SignInPrompt.tsx': 'signs in',
  'components/ads/AdReport.tsx': 'sends a report',
  'components/contact/ContactPage.tsx': 'sends a message',
  'components/errors/ErrorScreen.tsx': 'sends a report or searches',
  'components/home/SignInBanner.tsx': 'signs in',
  'components/live/LiveChatComposer.tsx': 'sends a chat message',
  'components/login/loginButton/': 'signs in',
  'components/moderation/ReportContentButton.tsx': 'sends a report in a dialog',
  'components/report/GuestReportPage.tsx': 'sends a report',
  'components/search/SearchExperience/SearchBar.tsx': 'search',
  'components/settings/TemplateEditorModal.tsx': 'saves in a modal',
  'components/studio/StudioNoChannel.tsx': 'creates the first channel, with nothing else on the page',
  'components/studio/StudioSignIn.tsx': 'signs in',
  'components/studio/comments/CommentsTab.tsx': 'posts a reply',
  'components/studio/customisation/design/ImageLibrary.tsx': 'search',
  'components/studio/editor/StudioTimeline.tsx': 'applies one edit to the timeline, which the editor saves',
  'components/studio/editor/StudioTitlesEditor.tsx': 'applies one title to the timeline, which the editor saves',
  'components/studio/site/SiteDomains.tsx': 'adds a domain',
  'components/studio/site/SitePages.tsx': 'adds a page',
  'components/studio/social/SocialAccounts.tsx': 'connects an account',
  'components/upgrade/PayParts.tsx': 'pays',
  'components/upgrade/UpgradePage.tsx': 'pays',
  'components/videoUpload/PlaylistPicker.tsx': 'creates a playlist in a popover',
  'components/videoEdit/captions/CaptionDraftsPanel.tsx': 'publishes one caption draft from its row',
  'components/watchHistory/index.tsx': 'search',
};

test('every Studio and settings page ends at its Save', () => {
  const { violations, saves } = checkSaveEndsPage(ts, { src: join(__dirname, '..'), oneOffForms });
  expect(violations).toEqual([]);
  expect(saves).toBeGreaterThan(15);
});
