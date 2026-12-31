/** Card and sign help for Remote config, English (`app-config.*` in lib/help/ids.ts); app-config.ar.ts has the same keys. */
const appConfig = {
  area: {
    title: 'Remote config',
    intro: 'Feature flags, config values and update policies for the native apps, changed without an app release.',
  },
  items: {
    preview: {
      label: 'JSON preview',
      tip: 'The document that will be stored when you save this tab.',
      body: 'It shows only when the tab has no problems. Fix the rules marked with a count first.',
    },
    'dry-run': {
      label: 'Try it',
      tip: 'What an app build would get with the drafts on this page, before you save.',
      body: 'Pick a platform, app, version and language to see the values that build gets. Nothing is stored.',
    },
    'downloads-visibility': {
      label: 'Public download page visibility',
      tip: 'Show or hide each app platform on the public Apps pages.',
      body: 'This is about files: an app published in a public store shows its store link whatever is chosen here. No file is offered until the App downloads switch in Features is on.',
    },
  },
};

export default appConfig;
