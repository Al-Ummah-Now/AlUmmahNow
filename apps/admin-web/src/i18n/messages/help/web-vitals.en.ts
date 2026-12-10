/** Card and sign help for Analytics › Web vitals, English (`web-vitals.*` in lib/help/ids.ts); web-vitals.ar.ts has the same keys. */
const webVitals = {
  area: {
    title: 'Web vitals',
    intro: 'How fast the videos site feels to real visitors, measured on one page load in {#20}. Only production is measured.',
  },
  items: {
    lcp: {
      label: 'Largest Contentful Paint (LCP)',
      tip: 'How long the main content takes to appear. Good is {#2500} ms or less; over {#4000} ms is poor.',
      body: 'The number is the {#75}th percentile: three loads in four were this fast or faster. Large images and slow first answers from the server raise it.',
    },
    cls: {
      label: 'Cumulative Layout Shift (CLS)',
      tip: 'How much the page jumps while it loads. Good is {#0.1} or less; over {#0.25} is poor.',
      body: 'It has no unit. Images and boxes without a set size push the page down when they arrive, and that raises it.',
    },
    inp: {
      label: 'Interaction to Next Paint (INP)',
      tip: 'How quickly the page answers a tap or click. Good is {#200} ms or less; over {#500} ms is poor.',
      body: 'Heavy scripts running when someone taps make it slower. The number is the {#75}th percentile of the slowest answer on each load.',
    },
    rating: {
      label: 'Rating',
      tip: 'Good, Needs improvement or Poor, at the {#75}th percentile of the sampled loads. Its detail says how many loads were sampled.',
      body: 'Each metric is rated against the limits Google uses, at the {#75}th percentile: three loads in four are at least this good. Google ranks pages by these ratings, so start with the rows that have the most loads.',
    },
    few: {
      label: 'Few samples',
      tip: 'Fewer than {#50} loads were sampled, so this number can still move a lot.',
      body: 'Choose a longer period or both languages to sample more loads.',
    },
  },
};

export default webVitals;
