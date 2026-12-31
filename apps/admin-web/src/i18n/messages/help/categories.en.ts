/** Card and sign help for the Categories page, English (`categories.*` in lib/help/ids.ts); categories.ar.ts has the same keys. */
const categories = {
  area: {
    title: 'Categories',
    intro: 'The video categories creators pick on upload and in Studio, and viewers browse in Explore and search.',
  },
  items: {
    list: {
      label: 'Order and status',
      tip: 'The categories in the order pickers, filters and Explore show them, and whether each is available or retired.',
      body: 'Move a row with its buttons, or with Alt+↑ and Alt+↓. A retired category is hidden from pickers, Explore, filters and AI suggestions; videos that have it keep it and its name. Restore it to make it available again. To hide every category from viewers for a while, turn off Video categories on the Features page instead: creators keep choosing categories, and nothing is lost.',
    },
    kids: {
      label: 'For kids',
      tip: 'Videos in this category count as made for kids, and each is checked before the category shows it.',
      body: 'Turning it on checks every video already in the category; until then the category shows none of them, though people can still watch and find them elsewhere. Results are on Videos in review, under Kids check.',
    },
    add: {
      label: 'Add a category',
      tip: 'A new category with an English and an Arabic name, and a value saved on each video.',
      body: 'The value uses lower-case letters, digits and _, and cannot be changed later. A short description with example words in English and Arabic helps the AI suggest the category.',
    },
    history: {
      label: 'Latest changes',
      tip: 'Categories added, edited, retired or restored, with who did it and when.',
      body: 'Every change on this page is recorded here, newest first.',
    },
  },
};

export default categories;
