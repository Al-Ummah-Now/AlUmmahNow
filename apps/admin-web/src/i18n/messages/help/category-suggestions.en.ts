/**
 * Card and sign help for Category suggestions, English (`category-suggestions.*` in lib/help/ids.ts);
 * category-suggestions.ar.ts has the same keys.
 */
const categorySuggestions = {
  area: {
    title: 'Category suggestions',
    intro: 'AI suggests a category for each video from its title, description, tags and captions. What each card shows, and how to read the bars and options.',
  },
  items: {
    explore: {
      label: 'What Explore shows',
      tip: 'Public, ready videos per category, and how many of them have a category AI set that nobody has reviewed.',
      body: 'Explore lists a category only when it has public, ready videos, so an empty category is hidden there. Uncategorised public videos are counted below the list: a backfill can suggest categories for them.',
    },
    usage: {
      label: 'AI usage today',
      tip: 'Whether suggestions are on, and what they used today: Workers AI neurons against the daily cap, calls and cost.',
      body: 'Today runs to midnight UTC. When the neurons reach the daily cap, new suggestions wait for the next day and are flagged, so the cap is a hard stop on spend for this feature.',
    },
    'usage-bar': {
      label: 'Daily cap used',
      tip: 'How much of today’s neuron cap suggestions have used.',
      body: 'The bar fills as the day’s neurons are used. Full means suggestions wait for tomorrow.',
    },
    settings: {
      label: 'Settings',
      tip: 'Whether the feature is on, the daily neuron cap, and the confidence above which the form preselects the suggestion.',
      body: 'The daily neuron cap is this feature’s budget guard. The preselect threshold runs from {#0.30} to {#0.95}: a suggestion at or above it is preselected in the upload form; below it the form shows the top options instead.',
    },
    backfill: {
      label: 'Backfill existing videos',
      tip: 'Queues one suggestion for every video without a category, a page at a time. Start with a dry run.',
      body: 'Videos that already have a suggestion, or a category a person chose, are skipped. A dry run counts what would be queued without queuing anything. Continue runs the next page.',
    },
    confidence: {
      label: 'Confidence',
      tip: 'How sure the AI is about its suggestion, from {#0} to {#100}%.',
      body: 'The bar fills with the suggestion’s confidence. A low one is worth a closer look; the other options show what else it considered.',
    },
    'other-option': {
      label: 'Other options',
      tip: 'Another category the AI considered, with its confidence.',
      body: 'When the top suggestion is wrong, the right category is often among these. Pick it in the row to confirm it.',
    },
  },
};

export default categorySuggestions;
