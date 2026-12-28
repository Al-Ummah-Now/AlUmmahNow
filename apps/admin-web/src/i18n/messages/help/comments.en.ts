/** Card and sign help for Comments, English (`comments.*` in lib/help/ids.ts); comments.ar.ts has the same keys. */
const comments = {
  area: {
    title: 'Comments',
    intro: 'Comments on videos across the platform: what the tags on each comment mean.',
  },
  items: {
    approval: {
      label: 'Comment approval',
      tip: 'While this is on, every new comment on every channel waits until the channel approves it.',
      body: 'It covers videos and community posts, and replies too. Each channel approves its comments in Studio, under Comments. A video that already holds its comments or has them turned off stays as it is. A channel owner’s own comments are never held. Comments that are already public stay public, and comments that are waiting keep waiting after you turn this off. Live chat is not included.',
    },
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
