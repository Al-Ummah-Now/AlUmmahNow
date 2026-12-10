/** Card and sign help for Comments, English (`comments.*` in lib/help/ids.ts); comments.ar.ts has the same keys. */
const comments = {
  area: {
    title: 'Comments',
    intro: 'Comments on videos across the platform: what the tags on each comment mean.',
  },
  items: {
    reply: {
      label: 'Reply',
      tip: 'This comment answers another comment, not the video itself.',
      body: 'Replies are one level deep: a reply always belongs to a top-level comment on the same video.',
    },
    hidden: {
      label: 'Hidden',
      tip: 'A moderator hid this comment. Viewers no longer see it.',
      body: 'A hidden comment stays stored so the decision can be checked, but it is not shown under the video. Hiding is usually the result of a report or a live chat decision.',
    },
  },
};

export default comments;
