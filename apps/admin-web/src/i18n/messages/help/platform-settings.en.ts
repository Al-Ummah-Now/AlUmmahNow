/** Card and sign help for Platform settings, English (`platform-settings.*` in lib/help/ids.ts); platform-settings.ar.ts has the same keys.
 *  The settings inside these cards have their own entries on the same guide page (packages/admin-help). */
const platformSettings = {
  area: {
    title: 'Platform settings',
    intro: 'Site-wide settings for the videos platform: notifications, download limits, outside services and their keys.',
  },
  items: {
    'rate-limits': {
      label: 'Request rate limits',
      tip: 'Set how often one visitor or account can perform each action per minute.',
      body: 'Choose a limit for each action. The highest available value comes from the API configuration.',
    },
    'community-uploads': {
      label: 'Community upload sizes',
      tip: 'Set separate size limits for images and GIFs in community posts.',
      body: 'Enter the maximum size in megabytes for each file type. The post form and the API both enforce these limits.',
    },
    collaborators: {
      label: 'Collaborators on a video',
      tip: 'Set how many other channels a video can have.',
      body: 'Open invitations count too. A lower number only stops new invitations: channels already named on a video stay.',
    },
    purge: {
      label: 'Purge run',
      tip: 'Track the scheduled or manually started cleanup for this retention period.',
      body: 'The status and progress show whether cleanup is still running. Super admins can start a run here.',
    },
    'recipient-lists': {
      label: 'Alert recipient lists',
      tip: 'Review who receives error reports, outage alerts, cost alerts and contact messages.',
      body: 'Super admins can edit each list by entering one email address per line. The history shows who changed the lists and when.',
    },
    retention: {
      label: 'Data retention',
      tip: 'How long deleted items can be restored and how long the Errors page keeps records.',
      body: 'Super admins can adjust each period separately. When the restore period changes, previously deleted items keep their original deadline.',
    },
    notifications: {
      label: 'Notifications',
      tip: 'What opening the notification menu does: clear the badge only, or also mark the shown notifications as read.',
      body: 'It applies to every user of the videos site. With Clear the badge only, notifications stay unread until the user marks them read or opens them.',
    },
    'download-limit': {
      label: 'Download rate limit',
      tip: 'How many download requests each signed-in viewer may make a day, and in a burst per minute.',
      body: 'Every signed-in viewer has the same download rights. The limits protect media from abuse without storing download counts.',
    },
    credentials: {
      label: 'Credentials',
      tip: 'Keys our services use to reach other providers. Create, rotate, replace or test one here.',
      body: 'A key is stored encrypted, takes effect within a minute everywhere, and is never shown again. Only super admins change them, and every change and test is in the audit log.',
    },
    'credential-state': {
      label: 'Key status',
      tip: 'Working, Needs attention, Not tested yet or Missing.',
      body: 'Working means its last test passed. Needs attention means the last test failed or the stored key can no longer be read; the line below says what is wrong. Not tested yet means it is set but has never been tested.',
    },
    qaf: {
      label: 'Qaf source search',
      tip: 'Lets creators find and cite passages from classical Islamic books in their posts.',
      body: 'Set the Qaf key and the search limits here. The weekly figure is the videos site’s remaining searches; other apps on the same Qaf account share its allowance.',
    },
    'qaf-status': {
      label: 'Qaf status',
      tip: 'Connected when a Qaf key is set, Key not set otherwise.',
      body: 'Creators can search only while it is connected and searches remain.',
    },
    'youtube-import': {
      label: 'YouTube import',
      tip: 'Lets creators move their own YouTube channel here from Studio.',
      body: 'They connect YouTube (read only) for titles, descriptions, playlists and captions, and upload the video files from their Google Takeout export. Set the Google OAuth client ID and secret here.',
    },
    'youtube-state': {
      label: 'YouTube import status',
      tip: 'Creators can connect, Off, or what is still needed: a client ID or the client secret.',
      body: 'Creators cannot connect until both the client ID and the client secret are set and the import is on.',
    },
    'youtube-secret': {
      label: 'Client secret',
      tip: 'Whether the Google OAuth client secret is set.',
      body: 'It is stored encrypted and never shown again. If it can no longer be read, set it again.',
    },
  },
};

export default platformSettings;
