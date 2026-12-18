/** Card and sign help for the Captions & translation page, English (`captions.*` in lib/help/ids.ts); captions.ar.ts has the same keys. */
const captions = {
  area: {
    title: 'Captions & translation',
    intro: 'Budgets and models for captions and machine translation, the Translate button for titles and descriptions, and the Quran translation editions.',
  },
  items: {
    budget: {
      label: 'Caption budget',
      tip: 'The monthly AI budget that transcription and transcript translation share.',
      body: 'Jobs over the limit wait, then resume on their own. The daily limit caps the most spent in one day as a share of the month; with no daily limit only the monthly cap applies. Days and months are UTC.',
    },
    transcription: {
      label: 'Transcription',
      tip: 'Speech to text for captions: what creators ask for in Studio, and automatic transcription of new videos when it is on.',
      body: 'A machine transcript is always a draft that a person reviews and publishes. Automatic transcription runs when a video finishes processing and has no captions yet; it is paid from the caption budget, never from the creator’s caption minutes. Longer videos than the set length are left for the creator to ask for.',
    },
    translation: {
      label: 'Transcript translation',
      tip: 'Machine translation of caption tracks into the target languages.',
      body: 'Creators ask for it in Studio, and it counts against their caption minutes. The languages marked automatic are also translated after every machine transcript and import, paid from the caption budget. Quran is never machine-translated.',
    },
    inline: {
      label: 'Title and description translation',
      tip: 'The Translate button beside titles and descriptions: free on every tier, with a daily limit per person.',
      body: 'Texts already translated are served from the cache and don’t count. Set how many texts one person may translate a day and the monthly budget, which is the backstop. The card shows today’s allowance and what was spent today and this month.',
    },
    usage: {
      label: 'Translations in the last {#30} days',
      tip: 'How many translation requests and texts there were by kind, and how many came from the cache.',
      body: 'Texts from the cache cost nothing. A high share from the cache means people often translate the same texts.',
    },
    history: {
      label: 'Recent changes',
      tip: 'Changes to these settings, with who made each one and when.',
      body: 'Every save on this page is recorded here, newest first.',
    },
    quran: {
      label: 'Quran translation editions',
      tip: 'Which Quran Foundation edition translated caption tracks use for Quran, per language.',
      body: 'Translated captions show Quran from Quran Foundation in this edition, unless the channel picked its own, and the edition’s name is shown with each passage. Pick a language, show its editions, then use one; Use the default goes back to the default edition.',
    },
    'deepl-key': {
      label: 'DeepL API key',
      tip: 'The key transcript and title translation use when Use DeepL is on. Only super admins set, test or remove it.',
      body: 'The key is encrypted when it is saved and is never shown again: the card shows only its last four characters, the plan, who set it and when, and the last test. Test key asks DeepL for this billing period’s usage. A refused key or used-up characters also show on the Errors page; translations use Workers AI until DeepL works again. Replacing or removing the key asks you to confirm it is you.',
    },
    'deepl-key-plan': {
      label: 'DeepL plan',
      tip: 'DeepL API Free for keys that end in “:fx”, DeepL API Pro for any other key.',
      body: 'Free keys have a monthly character allowance at no charge; Pro keys are billed per character. The plan is read from the key itself.',
    },
  },
};

export default captions;
