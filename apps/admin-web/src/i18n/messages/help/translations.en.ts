/** Card and sign help for the Translation management page, English (`translations.*` in lib/help/ids.ts); translations.ar.ts has the same keys. */
const translations = {
  area: {
    title: 'Translation management',
    intro: 'The interface texts of the platform in each language, and how to edit them.',
  },
  items: {
    version: {
      label: 'Version',
      tip: 'The version of the translations now in use.',
      body: 'When the version goes up, the apps see a change and fetch the texts again.',
    },
    languages: {
      label: 'Languages',
      tip: 'The languages the platform has texts for.',
      body: 'Each text has a value in each of these languages; edit them side by side below.',
    },
    sections: {
      label: 'Sections',
      tip: 'How many sections the texts are grouped into.',
      body: 'Pick a section below to see and edit its texts. Sections follow the parts of the platform, such as the header, videos or channels.',
    },
    guidelines: {
      label: 'Guidelines sections',
      tip: 'Which sections of the Community Guidelines page visitors see.',
      body: 'Each switch is one section, for English and Arabic together. Off removes the section from the page and keeps its text, and on brings it back. Only super admins can change them, and every change is in the audit log.',
    },
  },
};

export default translations;
