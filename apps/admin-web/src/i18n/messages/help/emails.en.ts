/** Card and sign help for Settings › Emails, English (`emails.*` in lib/help/ids.ts); emails.ar.ts has the same keys. */
const emails = {
  area: {
    title: 'Emails',
    intro: 'The words of the emails the site sends. Each email is written in English and Arabic; the person gets one language.',
  },
  items: {
    wording: {
      label: 'Wording',
      tip: 'The email’s subject and text in both languages, with placeholders that are filled in when it is sent.',
      body: 'Both languages are required. Translate fills one language from the other for you to check.',
    },
    videos: {
      label: 'Default invite video',
      tip: 'The video shown as a card in an invite that has no video of its own for its language.',
      body: 'Pick one per language, or leave it empty for none. A video that is no longer public is left out.',
    },
    preview: {
      label: 'Preview',
      tip: 'The real email layout with a made-up person, in the language you pick.',
      body: 'It shows your unsaved changes, so you can check them before saving. Switch between light and dark, and between desktop and phone widths.',
    },
    history: {
      label: 'History',
      tip: 'Every saved version, with who saved it and when.',
      body: 'Restoring a version saves it as a new one, so nothing is lost. Save or discard your changes before restoring.',
    },
    current: {
      label: 'Current',
      tip: 'The version the site sends now.',
      body: 'Restore another version to make it current.',
    },
  },
};

export default emails;
