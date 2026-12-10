/** Card and sign help for Social posting, English (`social.*` in lib/help/ids.ts); social.ar.ts has the same keys. */
const social = {
  area: {
    title: 'Social posting',
    intro: 'Creators connect X, Telegram, Bluesky and Mastodon in Studio, and their new videos, Shorts, live streams and posts are posted there. This page switches posting on and off, sets the X spend cap, sets up the networks that need an app or a bot, and shows what was posted and what failed.',
  },
  items: {
    switches: {
      label: 'Posting',
      tip: 'Switch posting on or off for every network at once, or for one network, and set the monthly X spend cap.',
      body: 'Off stops new posts; channel feeds and webhooks keep working. X charges for each post, more for a post with a link: at a cap of {#0} nothing is posted to X, and posts with a link pause once {#90}% of the cap is spent, while text-only posts go on until the cap. Only admins can change these settings.',
    },
    credentials: {
      label: 'Network setup',
      tip: 'The X developer app and the Telegram bot that posting uses. Bluesky and Mastodon need no setup here.',
      body: 'For X, create an app in the X developer portal with the callback URL shown, then enter its client ID and client secret. For Telegram, create a bot with BotFather and enter its token. Removing a setup stops posting to that network for every channel until it is set up again.',
    },
    configured: {
      label: 'Configured or Not set up',
      tip: 'Configured: this network can post. Not set up: its app or bot is missing, so nothing is posted there.',
      body: 'Bluesky and Mastodon show Configured on their own, since creators sign in to them directly. If the token encryption key is missing on this environment, every network shows Not set up.',
    },
    activity: {
      label: 'Posts in the last {#7} days',
      tip: 'How many posts each network had in the last {#7} days, by status: sent, queued, sending, failed, blocked or canceled.',
      body: 'Blocked means the post was held back on purpose, for example because posting to that network is switched off or the X spend cap was reached.',
    },
    accounts: {
      label: 'Connected accounts',
      tip: 'How many creator accounts are connected on each network, by status: connected, reconnect needed, disconnected or suspended.',
      body: 'Reconnect needed means the network no longer accepts the account’s sign-in; the creator reconnects it in Studio. Nothing is posted to an account until then.',
    },
    failures: {
      label: 'Recent failures',
      tip: 'The latest posts that failed: the network, the item, its channel, the reason and when.',
      body: 'Each failure says why in plain words, and you can show the network’s own message. Failed posts are also on the Errors page, where you can retry them.',
    },
    history: {
      label: 'Recent changes',
      tip: 'Who changed the posting settings or a network setup, and when.',
      body: 'Setup changes say whether it was saved or removed. Secrets are never shown here.',
    },
  },
};

export default social;
