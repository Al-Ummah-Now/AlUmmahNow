/**
 * Help and the identity tour (/[locale]/help, docs/features/HELP-AND-TOUR.md), en/ar.
 *
 * Every page is data: a topic has sections, a section has blocks. Inline text may use **bold**
 * and [a link](/path); a link's path is under the page's locale (`/settings/privacy` opens
 * `/{lang}/settings/privacy`). Pictures and clips are named by id; the capture script
 * (apps/web/e2e/help-capture) makes one file per id, language, device and light/dark.
 *
 * Social auto-post text follows the site's setup (owner rule: off or not set up leaves no trace): `{networks}` is
 * filled with the networks a creator can connect, a block with `network` shows only while that network is on, and a
 * section with `requires: 'socialNetworks'` is left out when none is (apps/web/src/lib/help/social.ts).
 *
 * Wording rules: names match what is on screen in each language; «مرئي / مرئيات» for video,
 * «المقاطع القصيرة» for Shorts (CLAUDE.md, wiki glossary).
 */

import type { UserFeatureKey } from './features';

export const HELP_TOPIC_IDS = ['start', 'watching', 'identity', 'creating', 'social', 'community', 'privacy', 'parents', 'appearance'] as const;
export type HelpTopicId = (typeof HELP_TOPIC_IDS)[number];

/** A whole topic that exists only while its feature is on: its page is a 404, and no list or search names it. */
export const HELP_TOPIC_FEATURES: Readonly<Partial<Record<HelpTopicId, UserFeatureKey>>> = Object.freeze({ parents: 'parentsGuide' });

/** Still pictures made by the capture script, one per language × desktop/phone × light/dark */
export const HELP_PICTURE_IDS = [
  'identity-menu',
  'identity-switch',
  'identity-comment',
  'start-signin',
  'start-profile',
  'watching-actions',
  'watching-library',
  'watching-playlists',
  'creating-upload',
  'creating-studio',
  'community-tab',
  'privacy-settings',
  'appearance-rail',
] as const;
export type HelpPictureId = (typeof HELP_PICTURE_IDS)[number];

/** Short silent loops (desktop, one per language × light/dark) with a still poster */
export const HELP_CLIP_IDS = ['identity-switch', 'creating-upload', 'watching-mini-player'] as const;
export type HelpClipId = (typeof HELP_CLIP_IDS)[number];

import type { SocialNetwork } from './social';

/**
 * A table row; the third item names the feature it is about, and the row is left out
 * while that feature is off for the reader (features.ts, "Hidden when off").
 */
export type HelpRow = [string, string] | [string, string, UserFeatureKey];

/** `feature`: the block is left out while that feature is off for the reader. */
export type HelpBlock = { feature?: UserFeatureKey } & (
  | { type: 'p'; text: string; network?: SocialNetwork }
  | { type: 'steps'; items: string[] }
  | { type: 'list'; items: string[] }
  | { type: 'tip'; text: string; network?: SocialNetwork }
  /** `markers` explains the numbered markers drawn on the picture, in order */
  | { type: 'figure'; picture: HelpPictureId; alt: string; markers?: string[] }
  | { type: 'clip'; clip: HelpClipId; label: string; caption: string }
  | { type: 'table'; head: [string, string]; rows: HelpRow[] }
  /** The "Show me" button: starts the identity tour on this page */
  | { type: 'tour'; text: string }
);

export interface HelpSection {
  /** Anchor on the page (#id), stable across languages */
  id: string;
  /** Shown (page, "On this page", search) only while this feature is on for the reader (wiki "Hidden when off") */
  feature?: UserFeatureKey;
  heading: string;
  blocks: HelpBlock[];
  /** Left out while no social network can be connected on the site */
  requires?: 'socialNetworks';
}

/** Keys of a section or block that hold a code the pages act on, not text a reader sees. */
const HELP_CODE_KEYS: ReadonlySet<string> = new Set(['id', 'type', 'feature', 'requires', 'network', 'picture', 'clip']);

/** Whether a path inside a Help section list (`0.blocks.1.type`) is a code, not text: a code key, or a table row's feature. */
export function isHelpCodePath(path: readonly string[]): boolean {
  return HELP_CODE_KEYS.has(path[path.length - 1] ?? '') || (path[path.length - 3] === 'rows' && path[path.length - 1] === '2');
}

export interface HelpTopic {
  title: string;
  /** One line on the Help home and in search */
  summary: string;
  sections: HelpSection[];
}

export interface HelpTourStep {
  title: string;
  body: string;
  /** The body on phones, where the control sits elsewhere (Help is under More in the tab bar) */
  phoneBody?: string;
}

export interface HelpTranslations {
  navLabel: string;
  title: string;
  lead: string;
  searchLabel: string;
  searchPlaceholder: string;
  searchEmpty: string;
  topicsHeading: string;
  onThisPage: string;
  related: string;
  backToHelp: string;
  takeTour: string;
  takeTourHint: string;
  /** Under each picture: "Numbered markers on the picture:" */
  markersLabel: string;
  playClip: string;
  /** "What's this?" link next to messages about channels */
  whatsThis: string;
  topics: Record<HelpTopicId, HelpTopic>;
  tour: {
    /** Accessible name of the tour card */
    label: string;
    welcomeTitle: string;
    welcomeBody: string;
    start: string;
    notNow: string;
    back: string;
    next: string;
    done: string;
    skip: string;
    /** "Step {current} of {total}" */
    stepOf: string;
    closed: string;
    steps: {
      account: HelpTourStep;
      actingAs: HelpTourStep;
      switch: HelpTourStep;
      upload: HelpTourStep;
      help: HelpTourStep;
    };
  };
}

export const HELP_EN: HelpTranslations = {
  navLabel: 'Help',
  title: 'Help',
  lead: 'How to watch, take part and share on {brand}, as yourself or as a channel.',
  searchLabel: 'Search Help',
  searchPlaceholder: 'Search Help, e.g. “switch channel”',
  searchEmpty: 'Type to search every Help page',
  topicsHeading: 'Topics',
  onThisPage: 'On this page',
  related: 'Related',
  backToHelp: 'All Help topics',
  takeTour: 'Take the tour',
  takeTourHint: 'A five-step tour of who you appear as on the site.',
  markersLabel: 'Numbered markers on the picture:',
  playClip: 'Play the clip',
  whatsThis: "What’s this?",
  topics: {
    start: {
      title: 'Getting started',
      summary: 'Sign in, set up your profile and find your way around.',
      sections: [
        {
          id: 'sign-in',
          heading: 'Sign in',
          blocks: [
            { type: 'p', text: 'Select **Sign in** at the end of the header. One {brand} account works on all our sites — videos, the main site and your profile — so you sign in once.' },
            { type: 'figure', picture: 'start-signin', alt: 'The header with the Sign in button at its end', markers: ['Sign in'] },
            { type: 'tip', text: 'Add a **passkey** in your account to sign in without a password, using a passkey saved on this device, in your password manager, on your phone or on a security key.' },
          ],
        },
        {
          id: 'profile',
          heading: 'Your profile and your name',
          blocks: [
            { type: 'p', text: 'Open the account menu (your picture at the top of the page) and select your name to open your profile.' },
            { type: 'p', text: 'Add a **display name**. It is what people see next to your comments when you act as yourself. Without one, we show your first and last name.' },
            { type: 'figure', picture: 'start-profile', alt: 'Your profile with the display name field', markers: ['Display name'] },
          ],
        },
        {
          id: 'find-your-way',
          heading: 'Find your way',
          blocks: [
            { type: 'p', text: 'Video cards show when the video was published. The view count appears after the first view.' },
            { type: 'p', text: 'If a search finds nothing, check the spelling, try other words or clear the filters. You can also open a channel or category from Explore when suggestions appear.' },
            { type: 'p', text: 'The side menu has Home, Explore and Subscriptions, then **You** (your own page) with History, Watch later and Liked videos. On a phone, open it with the menu button at the start of the header; Home, Explore, Subscriptions and You are also in the bar at the bottom of the screen.' },
          ],
        },
      ],
    },
    watching: {
      title: 'Watching',
      summary: 'The player, captions, the mini player, your playlists, notifications, Shorts, Watch later and History.',
      sections: [
        {
          id: 'player',
          heading: 'The player',
          blocks: [
            { type: 'p', text: 'Use the controls or the keyboard to play, pause, skip and change the volume. The settings button (the gear) holds **Quality** (Auto picks the best for your connection), **Speed** and **Autoplay next**.' },
            { type: 'p', text: 'Select **CC** to turn captions on. When a video has captions in more than one language, choose one in the same menu.' },
            { type: 'figure', picture: 'watching-actions', alt: 'The watch page with the action buttons under the player', markers: ['Like', 'Watch later', 'Save to a playlist'] },
          ],
        },
        {
          id: 'mini-player',
          heading: 'Keep watching while you browse',
          blocks: [
            { type: 'p', text: 'Scroll down the watch page while a video plays, to read the comments for example, and it carries on in a small player in the corner. Select it to go back up to the video, or close it. On a phone the player stays at the top of the screen instead.' },
            { type: 'clip', clip: 'watching-mini-player', label: 'Clip: the mini player', caption: 'Scrolling down to the comments: the video keeps playing in the corner.' },
          ],
        },
        {
          id: 'playlists',
          heading: 'Playlists and autoplay',
          blocks: [
            { type: 'p', text: 'Select **Save** under a video, or **Save to playlist** in a video card’s ⋮ menu, to add it to a playlist or start a new one. When you act as yourself (**Personal**), the playlists are your own.' },
            { type: 'p', text: 'Your playlists are in the **Playlists** section of **You**. **See all** lists them with **New playlist**, and each one opens in an editor for its details, cover and order, where you can also remove videos or delete it.' },
            { type: 'list', items: [
              '**Public:** listed and searchable.',
              '**Unlisted:** anyone with the link can open and play it, but it never shows in lists, channels, search or feeds.',
              '**Private:** only you (for a channel’s playlist, the people who manage the channel’s playlists).',
            ] },
            { type: 'figure', picture: 'watching-playlists', alt: 'Your playlists, with New playlist', markers: ['Your playlist', 'New playlist'] },
            { type: 'p', text: 'Play a playlist and the next video starts when one ends. Turn off **Autoplay next** in the settings menu to stop after each video. Your choice is kept on your account.' },
          ],
        },
        {
          id: 'notifications',
          heading: 'Notifications',
          blocks: [
            { type: 'p', text: 'The bell in the header shows how many notifications arrived since you last opened it (up to **9+**). Opening it clears that number on all your tabs and devices.' },
            { type: 'p', text: 'A notification stays unread until you open it or choose **Mark as read**; **Mark all as read** does them all, and **Mark as unread** brings one back. Depending on how the site is set up, opening the bell may also mark what it shows as read.' },
            { type: 'p', text: 'You get notifications on your account, whichever channel you are acting as.' },
          ],
        },
        {
          id: 'event-calendar',
          feature: 'eventCalendar',
          heading: 'Upcoming events and calendar',
          blocks: [
            { type: 'p', text: 'Open **[Events](/events)** from the side menu to see upcoming live streams, premieres and halqas across channels, with both Gregorian and Hijri dates.' },
            { type: 'p', text: 'Filter by event type or by channels you subscribe to, select **Notify me** for a reminder before an event starts, or add the feed to your own calendar app with **Subscribe (.ics)**.' },
          ],
        },
        {
          id: 'prayer-times',
          feature: 'prayerTimes',
          heading: 'Prayer times',
          blocks: [
            { type: 'p', text: 'Off until you turn it on. Open **[Settings → Islamic features](/settings/islamic)**, switch it on, and choose your city or select **Use my location**. Your location stays on your device; only the city is saved.' },
            { type: 'p', text: 'Home then shows the next prayer, and opens the day’s times with the direction of the Qibla. The times are calculated with the usual method in your city’s country; you can choose another method, and Standard or Hanafi for Asr. They are not a mosque’s announcement.' },
            { type: 'p', text: 'On a phone or tablet, **Show compass** on the prayer times page turns with you and says when you face the Qibla. Hold the phone flat, away from metal.' },
            { type: 'p', text: '**Prayer reminders** show a note on screen 10 minutes before each prayer you choose, while {brand} is open. They apply on that device only.' },
            { type: 'p', text: '**Pause videos at prayer time** pauses a video once when a prayer’s time begins. Choose **Resume later** or **Keep watching**. It applies on that device only.' },
            { type: 'p', text: 'Signed in, your choices follow your account. Signed out, they stay on the device.' },
          ],
        },
        {
          id: 'hijri-date',
          feature: 'hijriCalendar',
          heading: 'Hijri date',
          blocks: [
            { type: 'p', text: 'With **[Islamic features](/settings/islamic)** on, a video’s full date also shows its Hijri date, from the Umm al-Qura calendar. If your local moon sighting differs, move it by a day or two in the same settings.' },
          ],
        },
        {
          id: 'shorts',
          heading: 'Shorts',
          blocks: [
            { type: 'p', text: 'Shorts are vertical or square videos up to three minutes long. Swipe, scroll or use the arrow keys to move to the next one.' },
          ],
        },
        {
          id: 'watch-later',
          heading: 'Watch later and History',
          blocks: [
            { type: 'p', text: 'Select **Watch later** on a video, or in a video card’s menu, to keep it for later. Both are also on **You**, your own page.' },
            { type: 'p', text: 'They belong to your account, so they stay the same whichever channel you are acting as.' },
            { type: 'figure', picture: 'watching-library', alt: 'Your page, You, with Watch later and History', markers: ['Watch later', 'History'] },
          ],
        },
      ],
    },
    identity: {
      title: 'Acting as yourself or as a channel',
      summary: 'Who you appear as when you comment, like or subscribe, and how to switch.',
      sections: [
        {
          id: 'what-is-an-identity',
          heading: 'What “acting as” means',
          blocks: [
            { type: 'p', text: 'Everything you do in public — comments, replies, likes, votes and subscriptions — is done as one identity: **yourself**, or a **channel** you own or help run.' },
            { type: 'p', text: 'Your account is always you. A channel is a public face you can switch to and back from at any time.' },
          ],
        },
        {
          id: 'see-who',
          heading: 'See who you are acting as',
          blocks: [
            { type: 'p', text: 'Open the account menu. Your name is at the top. Under **Acting as** you see who you are acting as: a channel, tagged **Channel**, or your own picture and name, tagged **Personal**. When a channel is active, its picture and name also take the place of yours on the account button.' },
            { type: 'figure', picture: 'identity-menu', alt: 'The account menu: your account at the top, then Acting as with the active channel and Switch channel', markers: ['Your account. Always you.', 'The identity you are acting as now.', 'Switch channel'] },
            { type: 'tour', text: 'Show me in the menu' },
          ],
        },
        {
          id: 'switch',
          heading: 'Switch',
          blocks: [
            { type: 'steps', items: [
              'Open the account menu and select **Switch channel**.',
              'Pick yourself (your name, tagged **Personal**) at the top, or one of **Your channels** or **Channels you manage** (tagged **Channel**). A check mark shows the one in use.',
            ] },
            { type: 'p', text: 'Who you act as is chosen only here, in the account menu. Next to the comment box you see the picture of whoever you are acting as: your photo, or the channel’s logo.' },
            { type: 'clip', clip: 'identity-switch', label: 'Clip: switching who you act as', caption: 'Switching from a channel to yourself in the account menu; the picture next to the comment box changes.' },
            { type: 'figure', picture: 'identity-switch', alt: 'The channel list in the account menu', markers: ['You, tagged Personal', 'Your channel, tagged Channel'] },
            { type: 'tip', text: 'Switching never signs you out and never changes your account. Watch later, History, your subscriptions list and your settings stay the same.' },
          ],
        },
        {
          id: 'what-you-can-do',
          heading: 'What you can do as each',
          blocks: [
            { type: 'table', head: ['As yourself', 'As a channel'], rows: [
              ['Watch, and keep videos in Watch later and History', 'The same lists: they belong to your account'],
              ['Comment and reply on videos and posts', 'Comment and reply with the channel’s name and picture'],
              ['Like videos and comments, vote in polls', 'Like and vote as the channel'],
              ['Subscribe to channels', 'Subscribe as the channel'],
              ['Make your own playlists and save videos to them', 'Save to and manage the channel’s playlists'],
              ['—', 'Upload, use Studio and schedule', 'upload'],
              ['—', 'Go live', 'live'],
              ['—', 'Write posts on the channel’s Community tab (the owner)'],
            ] },
            { type: 'p', text: 'A like or a subscription belongs to the identity that made it. If you like a video as yourself and again as your channel, that is two likes. The **Subscribe** button shows whether the identity you are using now is subscribed.' },
            { type: 'p', text: '**Save** shows the playlists of whoever you are acting as: your own playlists, or the channel’s.' },
            { type: 'p', text: 'Your **Subscriptions** feed and list are for your whole account: each channel shows once, however you subscribed to it. **Unsubscribe** on the manage page removes all of your subscriptions to that channel. You can’t subscribe to your own channel.' },
            { type: 'figure', picture: 'identity-comment', alt: 'The comment box under a video, with the picture of whoever you are acting as next to it', markers: ['The picture of whoever you act as', 'The comment box'] },
          ],
        },
        {
          id: 'what-others-see',
          heading: 'What other people see',
          blocks: [
            { type: 'table', head: ['You act as', 'They see'], rows: [
              ['Yourself (Personal)', 'Your display name and profile picture'],
              ['A channel', 'The channel’s name and picture, linking to the channel'],
            ] },
          ],
        },
        {
          id: 'create-a-channel',
          feature: 'createChannel',
          heading: 'Create a channel',
          blocks: [
            { type: 'p', text: 'Open the account menu and select **Create channel**, give it a name, and it becomes the channel you are acting as.' },
          ],
        },
        {
          id: 'teams',
          heading: 'Channel teams',
          blocks: [
            { type: 'p', text: 'A channel has one owner. The owner can add other accounts as **Channel admin**, **Editor** or **Channel moderator**. Those channels appear under **Channels you manage**, with the role next to the name.' },
          ],
        },
        {
          id: 'accounts',
          heading: 'Several accounts or several channels?',
          blocks: [
            { type: 'list', items: [
              'A **channel** is another public face of the same person: one sign-in, one history.',
              'A second **account** is a separate sign-in with its own email, history and channels.',
            ] },
            { type: 'p', text: 'To add an account, select **Sign in to another account** in the account menu. It then appears under **More accounts**, so you can move between them.' },
          ],
        },
      ],
    },
    creating: {
      title: 'Uploading and Studio',
      summary: 'Upload videos, find files you already uploaded, use Studio and schedule.',
      sections: [
        {
          id: 'upload',
          feature: 'upload',
          heading: 'Upload',
          blocks: [
            { type: 'p', text: 'Uploading needs a channel. What you upload goes to the **channel you are acting as**, so check the account menu first. Acting as yourself, the upload page asks which channel, or offers to create one.' },
            { type: 'steps', items: [
              'Select **Upload** in the header (on phones, in the middle of the tab bar).',
              'Drop one or more files, or choose them.',
              'Add a title and details while the files upload. You can keep browsing while they finish.',
            ] },
            { type: 'clip', clip: 'creating-upload', label: 'Clip: uploading a video', caption: 'Choosing a file on the upload page, then adding its title while it uploads.' },
            { type: 'figure', picture: 'creating-upload', alt: 'The upload page', markers: ['The channel it goes to', 'Choose files'] },
          ],
        },
        {
          id: 'already-uploaded',
          feature: 'upload',
          heading: 'Already uploaded',
          blocks: [
            { type: 'p', text: 'If you pick a file you uploaded before, we say so: **Already uploaded**. Watch the existing video, or upload it again as a separate video.' },
          ],
        },
        {
          id: 'studio',
          heading: 'Studio',
          blocks: [
            { type: 'p', text: 'Open the account menu and select **Studio**. It opens the channel you are acting as: its videos, drafts, edits and analytics. Switch channel in the menu to manage another.' },
            { type: 'figure', picture: 'creating-studio', alt: 'Studio with the channel’s videos', markers: ['Your videos', 'Edit'] },
          ],
        },
        {
          id: 'go-live',
          feature: 'live',
          heading: 'Go live with OBS',
          blocks: [
            { type: 'p', text: 'In Studio, open **Content**, then **Live**, and select **New live stream**. The stream’s own page then shows its server URL, its stream key and your steps. Which steps are yours depends on how the server URL starts.' },
            { type: 'p', text: '**If the server URL starts with rtmps:**' },
            { type: 'steps', items: [
              'In OBS, open Settings, then Stream. Choose the service “Custom”, then paste the server URL and the stream key.',
              'In OBS, open Settings, then Output. Set “Output Mode” to “Advanced” and “Keyframe Interval” to 2 s, so viewers see your stream sooner.',
              'On the stream’s page in Studio, press **Go live**.',
              'In OBS, press Start Streaming.',
            ] },
            { type: 'p', text: '**If the server URL starts with https:**' },
            { type: 'steps', items: [
              'In OBS, open Settings, then Output. Choose the output mode “Advanced” and open the Recording tab. Fill it in with the values under “OBS recording settings” on the stream’s page.',
              'On the stream’s page in Studio, press **Go live**.',
              'In OBS, press Start Recording. That sends your stream to the site. Don’t press Start Streaming.',
            ] },
            { type: 'tip', text: 'Keep your stream key private: anyone with it can stream to your channel.' },
          ],
        },
        {
          id: 'scheduling',
          heading: 'Scheduling',
          blocks: [
            { type: 'p', text: 'Choose a publish date and time when you upload or in Studio. The video stays private until then.' },
          ],
        },
      ],
    },
    social: {
      title: 'Social accounts and scheduler tools',
      summary: 'Post new uploads to your social accounts, or use your channel feed in Hootsuite, Zapier, Make or IFTTT.',
      sections: [
        {
          id: 'auto-post',
          heading: 'Post automatically',
          requires: 'socialNetworks',
          blocks: [
            { type: 'p', text: 'In **Studio → Social**, connect {networks}. For each account, choose the language it posts in and what it posts: new videos, Shorts, live streams and community posts, as the video itself or as a link.' },
            { type: 'steps', items: ['Open **Studio → Social** and select **Connect** next to the network.', 'Sign in to the network and allow posting.', 'Tick what the account should post. Edit the **Post text** if you like.'] },
            { type: 'p', network: 'telegram', text: 'For Telegram, add the bot named on the page to your channel as an administrator and post the code it shows.' },
            { type: 'tip', text: 'If a post fails, **Recent posts** says why and offers **Try again**. A video that is too long or too large for a network can be posted as a link instead.' },
          ],
        },
        {
          id: 'feeds',
          heading: 'Use your channel feed',
          blocks: [
            { type: 'p', text: 'Every channel has RSS feeds: one for everything it publishes, and one each for videos, Shorts, posts and live. In **Studio → Social → Scheduler tools**, select **Copy feed URL** next to the feed you want. Choose Arabic for titles and links in Arabic.' },
          ],
        },
        {
          id: 'hootsuite',
          heading: 'Hootsuite',
          blocks: [
            { type: 'p', text: 'In Hootsuite, add a new RSS feed (or use an RSS app from the Hootsuite App Directory), paste the feed URL, and choose the social accounts it posts to.' },
          ],
        },
        {
          id: 'buffer',
          heading: 'Buffer, Zapier, Make and IFTTT',
          blocks: [
            { type: 'p', text: 'Buffer adds RSS items to your queue through Zapier or IFTTT: start with their RSS trigger, paste the feed URL, and choose Buffer as the action. Make works the same way.' },
            { type: 'p', text: 'To have each new item sent the moment it is published, add a webhook in **Studio → Social → Webhooks** and use the webhook trigger of Zapier or Make. Each request is signed with your webhook secret.' },
          ],
        },
        {
          id: 'previews',
          heading: 'Link previews',
          blocks: [
            { type: 'p', text: 'Links to videos, Shorts, posts and channels show a preview card with the title and thumbnail when you paste them into Facebook, WhatsApp, Telegram, LinkedIn, Slack or Discord. In **Studio → Content**, a video’s **Share kit** has its post text in English and Arabic, its link and its thumbnail.' },
          ],
        },
      ],
    },
    community: {
      title: 'Community',
      summary: 'Posts, polls, comments and the community guidelines.',
      sections: [
        {
          id: 'posts',
          heading: 'Posts and polls',
          blocks: [
            { type: 'p', text: 'Channels share updates, pictures and polls on their **Community** tab. Only the channel’s owner writes posts there.' },
            { type: 'figure', picture: 'community-tab', alt: 'A post on a channel’s Community tab, with the picture of whoever you act as next to the comment box', markers: ['The picture of whoever you act as'] },
          ],
        },
        {
          id: 'comments',
          heading: 'Comments and likes',
          blocks: [
            { type: 'p', text: 'Comment, reply, like and vote as whoever you are acting as. The picture next to the comment box shows who you will comment as. You can edit or delete your own comments.' },
          ],
        },
        {
          id: 'guidelines',
          heading: 'Community guidelines',
          blocks: [
            { type: 'p', text: 'Be respectful and stay on topic. The [community guidelines](/community-guidelines) say what is allowed. Comments that break them may be held for review or removed.' },
          ],
        },
      ],
    },
    privacy: {
      title: 'Privacy and your data',
      summary: 'Tracking choices, downloading your data and deleting it.',
      sections: [
        {
          id: 'privacy-data',
          heading: 'Privacy & data',
          blocks: [
            { type: 'p', text: 'Go to [Privacy & data](/settings/privacy).' },
            { type: 'list', items: [
              '**Tracking consent:** choose which optional data we may collect. Sign-in and language are always on.',
              '**Download your data:** a copy of everything we keep about you — profile, channels, videos, comments, history, subscriptions, posts and playlists.',
              '**Data on this device:** watch progress saved while you were signed out. Clear it any time.',
              '**Delete your data:** permanently deletes your profile, channels, videos, playlists, history, subscriptions and likes. Your comments and posts stay, without your name. You type a word to confirm.',
            ] },
            { type: 'figure', picture: 'privacy-settings', alt: 'The Privacy & data page', markers: ['Download your data', 'Delete your data'] },
          ],
        },
      ],
    },
    parents: {
      title: 'A guide for parents',
      summary: 'Who {brand} is for, and how to limit it with your device’s own controls.',
      sections: [
        {
          id: 'who-it-is-for',
          heading: 'Who it is for',
          blocks: [
            { type: 'p', text: '{brand} is for people of **13 and over**. It is not made for children: creators publish the videos themselves, and talks and news can be about subjects for older people.' },
            { type: 'p', text: 'The app stores show the app’s rating for your country. Your device’s parental controls use that rating to hide the app or to ask you first.' },
            { type: 'tip', text: 'The controls below belong to the device, so they also work when your child is not signed in here. We can’t see or change them.' },
          ],
        },
        {
          id: 'apple',
          heading: 'iPhone, iPad, Mac and Apple TV',
          blocks: [
            { type: 'list', items: [
              '**Hide the app by rating:** open **Settings**, then **Family**, and choose your child. In **Content & Privacy Restrictions**, choose an age rating for apps below 13+.',
              '**Limit the time:** on the same page for your child, set a time allowance for the app, or a schedule for when the device may be used.',
              '**Block the app:** choose it under your child’s apps and websites, then **Block App**.',
              '**On Mac:** open **System Settings**, then **Screen Time**.',
              '**On Apple TV:** open **Settings**, then **General**, then **Restrictions**.',
            ] },
            { type: 'p', text: 'Names differ a little between versions. On older ones, everything is in **Settings**, under **Screen Time**.' },
          ],
        },
        {
          id: 'android',
          heading: 'Android and Google TV',
          blocks: [
            { type: 'list', items: [
              '**Hide the app by rating:** in **Family Link**, choose your child, then **Controls**, then **Google Play**, and set the rating for apps.',
              '**Limit the time or block the app:** choose your child, then **Screen time**, then **App limits**.',
              '**On Google TV:** open **All settings**, then **Accounts & Profiles**, and choose your child’s profile.',
            ] },
          ],
        },
        {
          id: 'windows',
          heading: 'Windows',
          blocks: [
            { type: 'list', items: [
              '**By rating:** in **Microsoft Family Safety**, choose your child and set an age limit for apps. It covers apps from the Microsoft Store.',
              '**Limit the time or block the app:** set an app limit there. It also covers apps downloaded from a website.',
            ] },
          ],
        },
        {
          id: 'websites',
          heading: 'In a browser',
          blocks: [
            { type: 'p', text: 'To limit the site itself, add these addresses to the website limits of your device or your home network:' },
            { type: 'list', items: [
              '**{brandSite}** and every address that ends in it: all our sites.',
              '**{brandShortSite}:** our short links.',
            ] },
          ],
        },
        {
          id: 'report-something',
          heading: 'Report something',
          blocks: [
            { type: 'p', text: 'If you see something that shouldn’t be here, select **Report** on that video or comment. The [community guidelines](/community-guidelines) say what is allowed.' },
            { type: 'p', text: 'You can also [write to us](/contact), without an account.' },
          ],
        },
      ],
    },
    appearance: {
      title: 'Language and appearance',
      summary: 'English or Arabic, light or dark.',
      sections: [
        {
          id: 'language',
          heading: 'Language',
          blocks: [
            { type: 'p', text: 'When you first open the site without a language in the address, it opens in Arabic if Arabic is your browser’s main language, and in English otherwise. The site remembers the language you choose.' },
            { type: 'p', text: 'In the top bar, select **العربية** (or **English**) to switch the whole site, including the player. You stay on the same page.' },
            { type: 'figure', picture: 'appearance-rail', alt: 'The top bar with the language and light/dark buttons', markers: ['Light or dark', 'Language'] },
          ],
        },
        {
          id: 'light-dark',
          heading: 'Light and dark',
          blocks: [
            { type: 'p', text: 'Until you choose, the site follows your device’s light or dark setting. The button next to the language switches between light and dark, and the site remembers your choice.' },
          ],
        },
      ],
    },
  },
  tour: {
    label: 'Tour',
    welcomeTitle: 'Welcome to {brand}',
    welcomeBody: 'A five-step tour of who you appear as on the site. You can skip it and open it again from Help.',
    start: 'Start the tour',
    notNow: 'Not now',
    back: 'Back',
    next: 'Next',
    done: 'Done',
    skip: 'Skip tour',
    stepOf: 'Step {current} of {total}',
    closed: 'Tour closed',
    steps: {
      account: { title: 'This is you', body: 'Your account menu. This button shows who you are acting as: the active channel, or you.' },
      actingAs: { title: 'Who you are acting as', body: 'Comments, likes and subscriptions you make now carry this name and picture: a channel, or yourself.' },
      switch: { title: 'Switch any time', body: 'Pick yourself (tagged “Personal”) or a channel you own or manage (tagged “Channel”). You stay in the same account.' },
      upload: { title: 'Uploads go to the active channel', body: 'As yourself (Personal) you can still watch, comment, like, subscribe and make playlists. To upload, create a channel or switch to one.' },
      help: { title: 'Find this again in Help', body: 'Help is in the side menu, with “Take the tour”. Enjoy watching.', phoneBody: 'Help is under “More” in the tab bar, with “Take the tour”. Enjoy watching.' },
    },
  },
};

export const HELP_AR: HelpTranslations = {
  navLabel: 'المساعدة',
  title: 'المساعدة',
  lead: 'كيف تشاهد وتشارك وتنشر في {brand}، باسمك أو باسم قناة.',
  searchLabel: 'ابحث في المساعدة',
  searchPlaceholder: 'ابحث في المساعدة، مثل «تبديل القناة»',
  searchEmpty: 'اكتب للبحث في كل صفحات المساعدة',
  topicsHeading: 'المواضيع',
  onThisPage: 'في هذه الصفحة',
  related: 'ذو صلة',
  backToHelp: 'كل مواضيع المساعدة',
  takeTour: 'ابدأ الجولة',
  takeTourHint: 'جولة من خمس خطوات تعرّفك بالهوية التي تظهر بها في الموقع.',
  markersLabel: 'العلامات المرقّمة على الصورة:',
  playClip: 'شغّل المقطع',
  whatsThis: 'ما هذا؟',
  topics: {
    start: {
      title: 'البدء',
      summary: 'سجّل الدخول، وجهّز ملفك الشخصي، وتعرّف على الموقع.',
      sections: [
        {
          id: 'sign-in',
          heading: 'تسجيل الدخول',
          blocks: [
            { type: 'p', text: 'اختر **تسجيل الدخول** في طرف الشريط العلوي. حساب واحد في {brand} يكفيك في كل مواقعنا: موقع المرئيات والموقع الرئيسي وملفك الشخصي، فتسجّل الدخول مرة واحدة.' },
            { type: 'figure', picture: 'start-signin', alt: 'الشريط العلوي وفي طرفه زر تسجيل الدخول', markers: ['تسجيل الدخول'] },
            { type: 'tip', text: 'أضف **مفتاح مرور** في حسابك لتسجّل الدخول دون كلمة مرور، بمفتاح مرور محفوظ على هذا الجهاز أو في مدير كلمات المرور أو على هاتفك أو على مفتاح أمان.' },
          ],
        },
        {
          id: 'profile',
          heading: 'ملفك واسمك',
          blocks: [
            { type: 'p', text: 'افتح قائمة الحساب (صورتك في أعلى الصفحة) واختر اسمك لفتح ملفك الشخصي.' },
            { type: 'p', text: 'أضف **اسمًا معروضًا**، فهو ما يراه الناس بجانب تعليقاتك حين تتصرّف باسمك. وإن لم تضفه نعرض اسمك الأول واسم العائلة.' },
            { type: 'figure', picture: 'start-profile', alt: 'ملفك الشخصي وفيه حقل الاسم المعروض', markers: ['الاسم المعروض'] },
          ],
        },
        {
          id: 'find-your-way',
          heading: 'التنقّل في الموقع',
          blocks: [
            { type: 'p', text: 'تعرض بطاقة المرئي وقت نشره، ويظهر عدد المشاهدات بعد المشاهدة الأولى.' },
            { type: 'p', text: 'إذا لم تجد نتائج، فتحقّق من الإملاء أو جرّب كلمات أخرى أو امسح المرشحات. وعند ظهور الاقتراحات يمكنك فتح قناة أو تصنيف من «استكشف».' },
            { type: 'p', text: 'في القائمة الجانبية: الرئيسية و«استكشف» والاشتراكات، ثم **أنت** (صفحتك) ومعها السجل والمشاهدة لاحقًا والمرئيات التي أعجبتك. وعلى الهاتف تفتحها بزر القائمة في بداية الشريط العلوي، وتجد الرئيسية و«استكشف» والاشتراكات و«أنت» أيضًا في الشريط أسفل الشاشة.' },
          ],
        },
      ],
    },
    watching: {
      title: 'المشاهدة',
      summary: 'المشغّل والترجمة والمشغّل المصغّر وقوائم التشغيل والإشعارات والمقاطع القصيرة والمشاهدة لاحقًا والسجل.',
      sections: [
        {
          id: 'player',
          heading: 'المشغّل',
          blocks: [
            { type: 'p', text: 'استخدم أزرار التحكم أو لوحة المفاتيح للتشغيل والإيقاف والتقديم وتغيير الصوت. وفي زر الإعدادات (الترس): **الجودة** (التلقائية تختار الأنسب لاتصالك)، و**السرعة**، و**التشغيل التلقائي للتالي**.' },
            { type: 'p', text: 'اختر **CC** لإظهار الترجمة. وإن كان للمرئي ترجمات بأكثر من لغة فاختر ما تريد من القائمة نفسها.' },
            { type: 'figure', picture: 'watching-actions', alt: 'صفحة المشاهدة وأزرار الإجراءات تحت المشغّل', markers: ['أعجبني', 'مشاهدة لاحقًا', 'الحفظ في قائمة تشغيل'] },
          ],
        },
        {
          id: 'mini-player',
          heading: 'تابع المشاهدة أثناء التصفّح',
          blocks: [
            { type: 'p', text: 'إذا مرّرت صفحة المشاهدة إلى الأسفل والمرئي يعمل، لقراءة التعليقات مثلًا، يستمرّ في مشغّل صغير في زاوية الشاشة. اختره للعودة إلى المرئي، أو أغلقه. وعلى الهاتف يبقى المشغّل في أعلى الشاشة بدلًا من ذلك.' },
            { type: 'clip', clip: 'watching-mini-player', label: 'مقطع: المشغّل المصغّر', caption: 'التمرير إلى التعليقات: يستمرّ المرئي في الزاوية.' },
          ],
        },
        {
          id: 'playlists',
          heading: 'قوائم التشغيل والتشغيل التلقائي',
          blocks: [
            { type: 'p', text: 'اختر **حفظ** تحت المرئي، أو **حفظ في قائمة تشغيل** من قائمة ⋮ في بطاقة المرئي، لتضيفه إلى قائمة تشغيل أو تبدأ قائمة جديدة. وحين تتصرّف باسمك (**حساب شخصي**) تكون القوائم لك أنت.' },
            { type: 'p', text: 'تجد قوائمك في قسم **قوائم التشغيل** في صفحة **أنت**. ويعرضها **عرض الكل** مع **قائمة تشغيل جديدة**، وتُفتح كل قائمة في محرّر لتفاصيلها وغلافها وترتيبها، ومنه تحذف منها المرئيات أو تحذفها كلها.' },
            { type: 'list', items: [
              '**عامة:** تظهر في القوائم والبحث.',
              '**غير مُدرجة:** يفتحها ويشغّلها كل من لديه الرابط، لكنها لا تظهر في القوائم أو القنوات أو البحث أو الخلاصات.',
              '**خاصة:** لك وحدك (وفي قوائم القناة: لمن يديرون قوائم تشغيلها).',
            ] },
            { type: 'figure', picture: 'watching-playlists', alt: 'قوائم تشغيلك، ومعها «قائمة تشغيل جديدة»', markers: ['قائمتك', 'قائمة تشغيل جديدة'] },
            { type: 'p', text: 'شغّل قائمة تشغيل، وحين ينتهي مرئي يبدأ الذي يليه. أوقف **التشغيل التلقائي للتالي** من قائمة الإعدادات إن أردت التوقف بعد كل مرئي، ويُحفظ اختيارك في حسابك.' },
          ],
        },
        {
          id: 'notifications',
          heading: 'الإشعارات',
          blocks: [
            { type: 'p', text: 'يُظهر الجرس في الشريط العلوي عدد الإشعارات التي وصلت منذ آخر مرة فتحته فيها (حتى **٩+**). وفتحه يمسح هذا العدد في كل نوافذك وأجهزتك.' },
            { type: 'p', text: 'يبقى الإشعار غير مقروء حتى تفتحه أو تختار **تحديد كمقروء**؛ و**تحديد الكل كمقروء** يشملها كلها، و**تحديد كغير مقروء** يعيد إشعارًا إلى غير المقروء. وبحسب إعدادات الموقع، قد يجعل فتح الجرس ما يعرضه مقروءًا أيضًا.' },
            { type: 'p', text: 'تصلك الإشعارات على حسابك أيًّا كانت القناة التي تتصرّف باسمها.' },
          ],
        },
        {
          id: 'event-calendar',
          feature: 'eventCalendar',
          heading: 'الفعاليات القادمة والتقويم',
          blocks: [
            { type: 'p', text: 'افتح **[الفعاليات](/events)** من القائمة الجانبية لترى البثوث المباشرة والعروض الأولى والحلقات القادمة في القنوات، بالتاريخين الميلادي والهجري.' },
            { type: 'p', text: 'صفِّ العرض بحسب نوع الفعالية أو القنوات المشترك فيها، واختر **نبّهني** ليصلك تذكير قبل البدء، أو أضف الخلاصة إلى تطبيق التقويم لديك عبر **الاشتراك (ملف تقويم)**.' },
          ],
        },
        {
          id: 'prayer-times',
          feature: 'prayerTimes',
          heading: 'مواقيت الصلاة',
          blocks: [
            { type: 'p', text: 'متوقفة حتى تشغّلها. افتح **[الإعدادات، ثم الميزات الإسلامية](/settings/islamic)** وشغّلها، ثم اختر مدينتك أو اضغط **استخدم موقعي**. يبقى موقعك على جهازك، ولا نحفظ إلا المدينة.' },
            { type: 'p', text: 'تعرض الصفحة الرئيسية بعدها الصلاة التالية، ومنها تفتح مواقيت اليوم واتجاه القبلة. تُحسب المواقيت بالطريقة المعتادة في بلد مدينتك، ويمكنك اختيار طريقة أخرى، واختيار الجمهور أو الحنفي لصلاة العصر. وهي ليست إعلانًا من مسجد.' },
            { type: 'p', text: 'على الهاتف أو الجهاز اللوحي، اضغط **إظهار البوصلة** في صفحة مواقيت الصلاة، فتدور البوصلة معك وتخبرك متى تستقبل القبلة. أمسك الهاتف مستويًا، بعيدًا عن المعادن.' },
            { type: 'p', text: '**تذكير بالصلاة** يظهر على الشاشة قبل كل صلاة تختارها بعشر دقائق، ما دام موقع {brand} مفتوحًا. ويعمل على ذلك الجهاز فقط.' },
            { type: 'p', text: '**إيقاف المرئيات مؤقتًا عند وقت الصلاة** يوقف التشغيل مرة واحدة عند دخول الوقت. اختر **أكمل لاحقًا** أو **متابعة المشاهدة**. ويعمل على ذلك الجهاز فقط.' },
            { type: 'p', text: 'إن سجّلت الدخول فاختياراتك محفوظة في حسابك وتجدها على كل أجهزتك، وإلا فهي على جهازك وحده.' },
          ],
        },
        {
          id: 'hijri-date',
          feature: 'hijriCalendar',
          heading: 'التاريخ الهجري',
          blocks: [
            { type: 'p', text: 'عند تشغيل **[الميزات الإسلامية](/settings/islamic)** يظهر مع التاريخ الكامل لكل مرئي تاريخه الهجري بتقويم أم القرى. وإن اختلفت رؤية الهلال عندك فقدّمه أو أخّره يومًا أو يومين من الإعدادات نفسها.' },
          ],
        },
        {
          id: 'shorts',
          heading: 'المقاطع القصيرة',
          blocks: [
            { type: 'p', text: 'المقاطع القصيرة مرئيات عمودية أو مربّعة لا تزيد على ثلاث دقائق. اسحب أو مرّر أو استخدم مفاتيح الأسهم للانتقال إلى التالي.' },
          ],
        },
        {
          id: 'watch-later',
          heading: 'المشاهدة لاحقًا والسجل',
          blocks: [
            { type: 'p', text: 'اختر **مشاهدة لاحقًا** في صفحة المرئي أو من قائمة بطاقته لتحفظه لوقت لاحق. وتجد القائمتين أيضًا في صفحتك **أنت**.' },
            { type: 'p', text: 'وهما لحسابك، فتبقيان كما هما أيًّا كانت القناة التي تتصرّف باسمها.' },
            { type: 'figure', picture: 'watching-library', alt: 'صفحتك «أنت» وفيها المشاهدة لاحقًا والسجل', markers: ['مشاهدة لاحقًا', 'السجل'] },
          ],
        },
      ],
    },
    identity: {
      title: 'التصرّف باسمك أو باسم قناة',
      summary: 'الهوية التي تظهر بها حين تعلّق أو تُعجب أو تشترك، وكيف تبدّلها.',
      sections: [
        {
          id: 'what-is-an-identity',
          heading: 'ما معنى «تتصرّف باسم»؟',
          blocks: [
            { type: 'p', text: 'كل ما تفعله أمام الناس، من تعليق وردّ وإعجاب وتصويت واشتراك، تفعله بهوية واحدة: **باسمك أنت**، أو **باسم قناة** تملكها أو تساعد في إدارتها.' },
            { type: 'p', text: 'حسابك هو أنت دائمًا، والقناة وجه عامّ تنتقل إليه وتعود منه متى شئت.' },
          ],
        },
        {
          id: 'see-who',
          heading: 'اعرف باسم من تتصرّف',
          blocks: [
            { type: 'p', text: 'افتح قائمة الحساب. في أعلاها اسمك، وتحت **تتصرّف باسم** يظهر من تتصرّف باسمه: قناة وعليها وسم **قناة**، أو صورتك واسمك وعليهما وسم **حساب شخصي**. وحين تكون قناة نشطة تحلّ صورتها واسمها محلّ صورتك واسمك على زر الحساب.' },
            { type: 'figure', picture: 'identity-menu', alt: 'قائمة الحساب: حسابك في أعلاها، ثم «تتصرّف باسم» والقناة النشطة و«تبديل القناة»', markers: ['حسابك، وهو أنت دائمًا.', 'الهوية التي تتصرّف بها الآن.', 'تبديل القناة'] },
            { type: 'tour', text: 'أرني في القائمة' },
          ],
        },
        {
          id: 'switch',
          heading: 'التبديل',
          blocks: [
            { type: 'steps', items: [
              'افتح قائمة الحساب واختر **تبديل القناة**.',
              'اختر نفسك (اسمك وعليه وسم **حساب شخصي**) في أعلى القائمة، أو واحدة من **قنواتك** أو **القنوات التي تديرها** (وعليها وسم **قناة**). وتدلّ علامة الصح على المستخدمة الآن.',
            ] },
            { type: 'p', text: 'تختار من تتصرّف باسمه هنا فقط، في قائمة الحساب. وبجانب صندوق التعليق ترى صورة من تتصرّف باسمه: صورتك أو شعار القناة.' },
            { type: 'clip', clip: 'identity-switch', label: 'مقطع: تبديل الهوية', caption: 'التبديل من قناة إلى حسابك الشخصي في قائمة الحساب، فتتغيّر الصورة بجانب صندوق التعليق.' },
            { type: 'figure', picture: 'identity-switch', alt: 'قائمة القنوات في قائمة الحساب', markers: ['أنت، بوسم «حساب شخصي»', 'قناتك، بوسم «قناة»'] },
            { type: 'tip', text: 'التبديل لا يُخرجك من حسابك ولا يغيّره، وتبقى «مشاهدة لاحقًا» و«السجل» وقائمة اشتراكاتك وإعداداتك كما هي.' },
          ],
        },
        {
          id: 'what-you-can-do',
          heading: 'ما يمكنك فعله بكل هوية',
          blocks: [
            { type: 'table', head: ['باسمك', 'باسم قناة'], rows: [
              ['المشاهدة، وحفظ المرئيات في «مشاهدة لاحقًا» والسجل', 'القوائم نفسها، فهي لحسابك'],
              ['التعليق والردّ على المرئيات والمنشورات', 'التعليق والردّ باسم القناة وصورتها'],
              ['الإعجاب بالمرئيات والتعليقات، والتصويت', 'الإعجاب والتصويت باسم القناة'],
              ['الاشتراك في القنوات', 'الاشتراك باسم القناة'],
              ['إنشاء قوائم تشغيلك وحفظ المرئيات فيها', 'الحفظ في قوائم تشغيل القناة وإدارتها'],
              ['—', 'رفع المرئيات والاستوديو والجدولة', 'upload'],
              ['—', 'البث المباشر', 'live'],
              ['—', 'كتابة المنشورات في تبويب المجتمع (لمالك القناة)'],
            ] },
            { type: 'p', text: 'الإعجاب والاشتراك يتبعان الهوية التي قامت بهما؛ فإن أعجبك مرئي باسمك ثم باسم قناتك فهذان إعجابان. ويُظهر زر **اشترك** هل الهوية التي تستخدمها الآن مشتركة أم لا.' },
            { type: 'p', text: 'ويعرض زر **حفظ** قوائم تشغيل الهوية التي تتصرّف بها: قوائمك أنت، أو قوائم القناة.' },
            { type: 'p', text: 'صفحة **الاشتراكات** وقائمتها لحسابك كله: تظهر كل قناة مرة واحدة أيًّا كانت الهوية التي اشتركت بها. و**إلغاء الاشتراك** في صفحة الإدارة يلغي كل اشتراكاتك في تلك القناة. ولا يمكنك الاشتراك في قناتك.' },
            { type: 'figure', picture: 'identity-comment', alt: 'صندوق التعليق تحت المرئي، وبجانبه صورة من تتصرّف باسمه', markers: ['صورة من تتصرّف باسمه', 'صندوق التعليق'] },
          ],
        },
        {
          id: 'what-others-see',
          heading: 'ما يراه الآخرون',
          blocks: [
            { type: 'table', head: ['تتصرّف باسم', 'يرون'], rows: [
              ['نفسك (حساب شخصي)', 'اسمك المعروض وصورة ملفك'],
              ['قناة', 'اسم القناة وصورتها مع رابط إليها'],
            ] },
          ],
        },
        {
          id: 'create-a-channel',
          feature: 'createChannel',
          heading: 'إنشاء قناة',
          blocks: [
            { type: 'p', text: 'افتح قائمة الحساب واختر **إنشاء قناة** وسمِّها، فتصبح القناة التي تتصرّف باسمها.' },
          ],
        },
        {
          id: 'teams',
          heading: 'فريق القناة',
          blocks: [
            { type: 'p', text: 'لكل قناة مالك واحد، ويستطيع أن يضيف حسابات أخرى بدور **مشرف القناة** أو **محرر** أو **مراقب القناة**. وتظهر هذه القنوات لهم تحت **القنوات التي تديرها** وبجانب الاسم الدور.' },
          ],
        },
        {
          id: 'accounts',
          heading: 'أكثر من حساب أم أكثر من قناة؟',
          blocks: [
            { type: 'list', items: [
              '**القناة** وجه عامّ آخر للشخص نفسه: تسجيل دخول واحد وسجل واحد.',
              '**الحساب** الثاني دخول منفصل ببريد وسجل وقنوات خاصة به.',
            ] },
            { type: 'p', text: 'لإضافة حساب اختر **تسجيل الدخول بحساب آخر** في قائمة الحساب، فيظهر بعدها تحت **حسابات أخرى** لتنتقل بينهما.' },
          ],
        },
      ],
    },
    creating: {
      title: 'الرفع والاستوديو',
      summary: 'ارفع المرئيات، واعرف الملفات المرفوعة من قبل، واستخدم الاستوديو والجدولة.',
      sections: [
        {
          id: 'upload',
          feature: 'upload',
          heading: 'رفع مرئي',
          blocks: [
            { type: 'p', text: 'الرفع يحتاج قناة. ما ترفعه يذهب إلى **القناة التي تتصرّف باسمها**، فتحقّق منها في قائمة الحساب أولًا. وإن كنت تتصرّف باسمك، تسألك صفحة الرفع عن القناة أو تعرض إنشاء واحدة.' },
            { type: 'steps', items: [
              'اختر **رفع مرئي** في الشريط العلوي (وفي الهاتف وسط شريط التبويبات).',
              'أفلت ملفًا أو أكثر، أو اخترها.',
              'أضف العنوان والتفاصيل أثناء الرفع، ويمكنك متابعة التصفّح حتى يكتمل.',
            ] },
            { type: 'clip', clip: 'creating-upload', label: 'مقطع: رفع مرئي', caption: 'اختيار ملف في صفحة الرفع ثم إضافة عنوانه أثناء الرفع.' },
            { type: 'figure', picture: 'creating-upload', alt: 'صفحة الرفع', markers: ['القناة التي يذهب إليها', 'اختيار الملفات'] },
          ],
        },
        {
          id: 'already-uploaded',
          feature: 'upload',
          heading: 'تم رفعه من قبل',
          blocks: [
            { type: 'p', text: 'إذا اخترت ملفًا رفعته سابقًا نخبرك بأنه **تم رفعه من قبل**، فشاهد المرئي الموجود، أو ارفعه مرة أخرى مرئيًا منفصلًا.' },
          ],
        },
        {
          id: 'studio',
          heading: 'الاستوديو',
          blocks: [
            { type: 'p', text: 'افتح قائمة الحساب واختر **الاستوديو**. يفتح على القناة التي تتصرّف باسمها: مرئياتها والمسودات والتعديل والإحصاءات. ولإدارة قناة أخرى بدّل القناة من القائمة.' },
            { type: 'figure', picture: 'creating-studio', alt: 'الاستوديو ومرئيات القناة', markers: ['مرئياتك', 'تعديل'] },
          ],
        },
        {
          id: 'go-live',
          feature: 'live',
          heading: 'البث المباشر عبر OBS',
          blocks: [
            { type: 'p', text: 'في الاستوديو افتح **المحتوى** ثم **البث المباشر**، واختر **بث مباشر جديد**. تعرض صفحة البث بعدها عنوان الخادم ومفتاح البث والخطوات. وتختلف الخطوات بحسب بداية عنوان الخادم.' },
            { type: 'p', text: '**إذا كان عنوان الخادم يبدأ بـ rtmps:**' },
            { type: 'steps', items: [
              'في OBS افتح «الإعدادات» (Settings) ثم «البث» (Stream). اختر الخدمة «مخصّص» (Custom)، ثم الصق عنوان الخادم ومفتاح البث.',
              'في OBS افتح «الإعدادات» (Settings) ثم «المخرجات» (Output). اجعل «وضع المخرجات» (Output Mode) «متقدم» (Advanced)، و«الفاصل بين الإطارات الرئيسية» (Keyframe Interval) ثانيتين، ليصل بثك إلى المشاهدين أسرع.',
              'في صفحة البث في الاستوديو اضغط **ابدأ البث**.',
              'في OBS اضغط «بدء البث» (Start Streaming).',
            ] },
            { type: 'p', text: '**إذا كان عنوان الخادم يبدأ بـ https:**' },
            { type: 'steps', items: [
              'في OBS افتح «الإعدادات» (Settings) ثم «المخرجات» (Output). اختر وضع المخرجات «متقدم» (Advanced) وافتح تبويب «التسجيل» (Recording)، ثم املأه بالقيم التي تحت «إعدادات التسجيل في OBS» في صفحة البث.',
              'في صفحة البث في الاستوديو اضغط **ابدأ البث**.',
              'في OBS اضغط «بدء التسجيل» (Start Recording)، فهو الذي يرسل بثك إلى الموقع. لا تضغط «بدء البث» (Start Streaming).',
            ] },
            { type: 'tip', text: 'احفظ مفتاح البث سرًّا: من يملكه يستطيع البث إلى قناتك.' },
          ],
        },
        {
          id: 'scheduling',
          heading: 'الجدولة',
          blocks: [
            { type: 'p', text: 'اختر تاريخ النشر ووقته عند الرفع أو في الاستوديو، ويبقى المرئي خاصًا حتى ذلك الحين.' },
          ],
        },
      ],
    },
    social: {
      title: 'حسابات التواصل وأدوات الجدولة',
      summary: 'انشر ما ترفعه في حساباتك على مواقع التواصل، أو استخدم خلاصة قناتك في Hootsuite أو Zapier أو Make أو IFTTT.',
      sections: [
        {
          id: 'auto-post',
          heading: 'النشر التلقائي',
          requires: 'socialNetworks',
          blocks: [
            { type: 'p', text: 'في **الاستوديو ← التواصل الاجتماعي** اربط {networks}. اختر لكل حساب لغة النشر وما يُنشر: المرئيات والمقاطع القصيرة والبث المباشر ومنشورات المجتمع الجديدة، بالمرئي نفسه أو برابط.' },
            { type: 'steps', items: ['افتح **الاستوديو ← التواصل الاجتماعي** واختر **ربط** بجانب الشبكة.', 'سجّل الدخول إلى الشبكة واسمح بالنشر.', 'حدّد ما ينشره الحساب، وعدّل **نص المنشور** إن شئت.'] },
            { type: 'p', network: 'telegram', text: 'في تيليجرام، أضف البوت المذكور في الصفحة إلى قناتك مشرفًا وانشر الرمز الذي يظهر.' },
            { type: 'tip', text: 'إذا فشل منشور، توضّح **المنشورات الأخيرة** السبب وتعرض **إعادة المحاولة**. ويمكن نشر المرئي الأطول أو الأكبر مما تقبله الشبكة رابطًا بدلًا من ذلك.' },
          ],
        },
        {
          id: 'feeds',
          heading: 'استخدام خلاصة قناتك',
          blocks: [
            { type: 'p', text: 'لكل قناة خلاصات RSS: واحدة لكل ما تنشره، وواحدة لكل من المرئيات والمقاطع القصيرة والمنشورات والبث المباشر. في **الاستوديو ← التواصل الاجتماعي ← أدوات الجدولة** اختر **نسخ رابط الخلاصة** بجانب الخلاصة التي تريدها. اختر العربية لتحصل على العناوين والروابط بالعربية.' },
          ],
        },
        {
          id: 'hootsuite',
          heading: 'Hootsuite',
          blocks: [
            { type: 'p', text: 'في Hootsuite، أضف خلاصة RSS جديدة (أو استخدم أحد تطبيقات RSS من دليل تطبيقات Hootsuite)، والصق رابط الخلاصة، واختر حسابات التواصل التي تنشر فيها.' },
          ],
        },
        {
          id: 'buffer',
          heading: 'Buffer وZapier وMake وIFTTT',
          blocks: [
            { type: 'p', text: 'يضيف Buffer عناصر RSS إلى قائمة الانتظار عبر Zapier أو IFTTT: ابدأ بمُشغِّل RSS لديهما، والصق رابط الخلاصة، واختر Buffer إجراءً. ويعمل Make بالطريقة نفسها.' },
            { type: 'p', text: 'ليصلك كل عنصر جديد فور نشره، أضف ويب هوك من **الاستوديو ← التواصل الاجتماعي ← الويب هوكس** واستخدم مُشغِّل الويب هوك (Webhook) في Zapier أو Make. كل طلب موقَّع بسرّ الويب هوك الخاص بك.' },
          ],
        },
        {
          id: 'previews',
          heading: 'معاينات الروابط',
          blocks: [
            { type: 'p', text: 'تظهر روابط المرئيات والمقاطع القصيرة والمنشورات والقنوات ببطاقة معاينة فيها العنوان والصورة المصغّرة عند لصقها في فيسبوك وواتساب وتيليجرام ولينكدإن وSlack وDiscord. وفي **الاستوديو ← المحتوى** تضم **حزمة المشاركة** لكل مرئي نص المنشور بالعربية والإنجليزية ورابطه وصورته المصغّرة.' },
          ],
        },
      ],
    },
    community: {
      title: 'المجتمع',
      summary: 'المنشورات واستطلاعات الرأي والتعليقات وإرشادات المجتمع.',
      sections: [
        {
          id: 'posts',
          heading: 'المنشورات واستطلاعات الرأي',
          blocks: [
            { type: 'p', text: 'تنشر القنوات أخبارها وصورها واستطلاعاتها في تبويب **المجتمع**، ولا يكتب المنشورات فيه إلا مالك القناة.' },
            { type: 'figure', picture: 'community-tab', alt: 'منشور في تبويب المجتمع في قناة، وبجانب صندوق التعليق صورة من تتصرّف باسمه', markers: ['صورة من تتصرّف باسمه'] },
          ],
        },
        {
          id: 'comments',
          heading: 'التعليقات والإعجابات',
          blocks: [
            { type: 'p', text: 'علّق ورُدّ وأعجب وصوّت بالهوية التي تتصرّف بها، وتدلّك الصورة بجانب صندوق التعليق على من ستعلّق باسمه. ويمكنك تعديل تعليقاتك أو حذفها.' },
          ],
        },
        {
          id: 'guidelines',
          heading: 'إرشادات المجتمع',
          blocks: [
            { type: 'p', text: 'احترم الآخرين والتزم بموضوع النقاش. تبيّن [إرشادات المجتمع](/community-guidelines) المسموح، وقد تُحجز التعليقات المخالفة للمراجعة أو تُحذف.' },
          ],
        },
      ],
    },
    privacy: {
      title: 'الخصوصية وبياناتك',
      summary: 'خيارات التتبع وتنزيل بياناتك وحذفها.',
      sections: [
        {
          id: 'privacy-data',
          heading: 'الخصوصية والبيانات',
          blocks: [
            { type: 'p', text: 'اذهب إلى [الخصوصية والبيانات](/settings/privacy).' },
            { type: 'list', items: [
              '**الموافقة على التتبع:** اختر البيانات الاختيارية التي يمكننا جمعها، أما تسجيل الدخول واللغة فدائمان.',
              '**تنزيل بياناتك:** نسخة من كل ما نحفظه عنك: الملف الشخصي والقنوات والمرئيات والتعليقات والسجل والاشتراكات والمنشورات وقوائم التشغيل.',
              '**البيانات على هذا الجهاز:** تقدّم المشاهدة المحفوظ أثناء عدم تسجيل الدخول، وتستطيع مسحه متى شئت.',
              '**حذف بياناتك:** يحذف نهائيًا ملفك وقنواتك ومرئياتك وقوائم التشغيل والسجل والاشتراكات والإعجابات، وتبقى تعليقاتك ومنشوراتك بلا اسمك. وتكتب كلمة للتأكيد.',
            ] },
            { type: 'figure', picture: 'privacy-settings', alt: 'صفحة الخصوصية والبيانات', markers: ['تنزيل بياناتك', 'حذف بياناتك'] },
          ],
        },
      ],
    },
    parents: {
      title: 'دليل الوالدين',
      summary: 'لمن هذا الموقع وتطبيقاته، وكيف تضع لها حدودًا بأدوات جهازك نفسه.',
      sections: [
        {
          id: 'who-it-is-for',
          heading: 'لمن هذا الموقع',
          blocks: [
            { type: 'p', text: '{brand} لمن بلغ **١٣ عامًا فأكثر**. والموقع وتطبيقاته ليست موجّهة للأطفال: ينشر صنّاع المحتوى مرئياتهم بأنفسهم، وقد تتناول الكلمات والأخبار مواضيع تناسب من هم أكبر سنًّا.' },
            { type: 'p', text: 'تعرض متاجر التطبيقات تصنيف التطبيق العمري في بلدك. وبه تخفي أدوات الرقابة الأبوية في جهازك التطبيق أو تطلب موافقتك أولًا.' },
            { type: 'tip', text: 'الأدوات التالية تابعة للجهاز، فهي تعمل أيضًا حين لا يكون طفلك مسجّل الدخول هنا. ولا يمكننا رؤيتها ولا تغييرها.' },
          ],
        },
        {
          id: 'apple',
          heading: 'آيفون وآيباد وماك وApple TV',
          blocks: [
            { type: 'list', items: [
              '**إخفاء التطبيق حسب التصنيف:** افتح **الإعدادات**، ثم **العائلة**، واختر طفلك. وفي **قيود المحتوى والخصوصية** اختر للتطبيقات تصنيفًا عمريًّا أقل من ١٣+.',
              '**تحديد الوقت:** في صفحة طفلك نفسها، حدّد وقتًا مسموحًا للتطبيق، أو جدولًا لأوقات استخدام الجهاز.',
              '**حظر التطبيق:** اختره من تطبيقات طفلك ومواقعه، ثم اختر **حظر التطبيق**.',
              '**على ماك:** افتح **إعدادات النظام**، ثم **مدة استخدام الجهاز**.',
              '**على Apple TV:** افتح **الإعدادات**، ثم **عام**، ثم **القيود**.',
            ] },
            { type: 'p', text: 'تختلف الأسماء قليلًا بين الإصدارات. وفي الأقدم منها تجد كل ذلك في **الإعدادات** تحت **مدة استخدام الجهاز**.' },
          ],
        },
        {
          id: 'android',
          heading: 'أندرويد وGoogle TV',
          blocks: [
            { type: 'list', items: [
              '**إخفاء التطبيق حسب التصنيف:** في **Family Link** اختر طفلك، ثم **عناصر التحكم**، ثم **Google Play**، وحدّد تصنيف التطبيقات.',
              '**تحديد الوقت أو حظر التطبيق:** اختر طفلك، ثم **مدة استخدام الجهاز**، ثم **حدود التطبيقات**.',
              '**على Google TV:** افتح **كل الإعدادات**، ثم **الحسابات والملفات الشخصية**، واختر ملف طفلك.',
            ] },
          ],
        },
        {
          id: 'windows',
          heading: 'ويندوز',
          blocks: [
            { type: 'list', items: [
              '**حسب التصنيف:** في **Microsoft Family Safety** اختر طفلك وحدّد عمرًا للتطبيقات. ويشمل ذلك تطبيقات متجر مايكروسوفت.',
              '**تحديد الوقت أو حظر التطبيق:** ضع هناك حدًّا للتطبيق. ويشمل ذلك أيضًا ما نُزّل من موقع.',
            ] },
          ],
        },
        {
          id: 'websites',
          heading: 'في المتصفح',
          blocks: [
            { type: 'p', text: 'لوضع حدود للموقع نفسه، أضف هذه العناوين إلى قيود المواقع في جهازك أو في شبكة منزلك:' },
            { type: 'list', items: [
              '**{brandSite}** وكل عنوان ينتهي به: جميع مواقعنا.',
              '**{brandShortSite}:** روابطنا القصيرة.',
            ] },
          ],
        },
        {
          id: 'report-something',
          heading: 'أبلِغ عن شيء',
          blocks: [
            { type: 'p', text: 'إذا رأيت ما لا ينبغي أن يكون هنا، فاختر **إبلاغ** عند ذلك المرئي أو التعليق. وتوضّح [إرشادات المجتمع](/community-guidelines) ما هو مسموح به.' },
            { type: 'p', text: 'ويمكنك أيضًا أن [تكتب إلينا](/contact)، من دون حساب.' },
          ],
        },
      ],
    },
    appearance: {
      title: 'اللغة والمظهر',
      summary: 'العربية أو الإنجليزية، فاتح أو داكن.',
      sections: [
        {
          id: 'language',
          heading: 'اللغة',
          blocks: [
            { type: 'p', text: 'عند فتح الموقع لأول مرة من دون تحديد اللغة في العنوان، يظهر بالعربية إذا كانت لغة متصفّحك الأساسية هي العربية، وبالإنجليزية في غير ذلك. ويتذكّر الموقع اللغة التي تختارها.' },
            { type: 'p', text: 'في الشريط العلوي اختر **English** (أو **العربية**) لتبديل لغة الموقع كله، ومنه المشغّل، وتبقى في الصفحة نفسها.' },
            { type: 'figure', picture: 'appearance-rail', alt: 'الشريط العلوي وفيه زرّا اللغة والوضع الفاتح والداكن', markers: ['فاتح أو داكن', 'اللغة'] },
          ],
        },
        {
          id: 'light-dark',
          heading: 'الفاتح والداكن',
          blocks: [
            { type: 'p', text: 'إلى أن تختار، يتبع الموقع إعداد جهازك للوضع الفاتح أو الداكن. والزر بجانب اللغة يبدّل بينهما، ويتذكّر الموقع اختيارك.' },
          ],
        },
      ],
    },
  },
  tour: {
    label: 'الجولة',
    welcomeTitle: 'أهلًا بك في {brand}',
    welcomeBody: 'جولة من خمس خطوات تعرّفك بالهوية التي تظهر بها في الموقع. يمكنك تخطّيها وفتحها لاحقًا من المساعدة.',
    start: 'ابدأ الجولة',
    notNow: 'ليس الآن',
    back: 'السابق',
    next: 'التالي',
    done: 'تم',
    skip: 'تخطَّ الجولة',
    stepOf: 'الخطوة {current} من {total}',
    closed: 'انتهت الجولة',
    steps: {
      account: { title: 'هذا أنت', body: 'قائمة حسابك. يُظهر هذا الزر من تتصرّف باسمه: القناة النشطة، أو أنت.' },
      actingAs: { title: 'باسم من تتصرّف', body: 'التعليقات والإعجابات والاشتراكات التي تقوم بها الآن تحمل هذا الاسم وهذه الصورة: قناة، أو اسمك أنت.' },
      switch: { title: 'بدّل متى شئت', body: 'اختر نفسك (بوسم «حساب شخصي») أو قناة تملكها أو تديرها (بوسم «قناة»). وتبقى في الحساب نفسه.' },
      upload: { title: 'الرفع يذهب إلى القناة النشطة', body: 'باسمك (حساب شخصي) يمكنك المشاهدة والتعليق والإعجاب والاشتراك وإنشاء قوائم التشغيل. وللرفع، أنشئ قناة أو انتقل إلى إحدى قنواتك.' },
      help: { title: 'تجد الجولة في المساعدة', body: 'المساعدة في القائمة الجانبية، ومنها «ابدأ الجولة». مشاهدة طيبة.', phoneBody: 'المساعدة تحت «المزيد» في شريط التبويبات، ومنها «ابدأ الجولة». مشاهدة طيبة.' },
    },
  },
};
