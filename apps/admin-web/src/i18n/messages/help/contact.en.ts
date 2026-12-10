/** Card and sign help for Contact messages, English (`contact.*` in lib/help/ids.ts); contact.ar.ts has the same keys. */
const contact = {
  area: {
    title: 'Contact messages',
    intro: 'Messages people send from the Contact us page: their status, the emails they trigger, and the cards on a message.',
  },
  items: {
    status: {
      label: 'Message status',
      tip: 'Open: new. In progress: someone is on it. Replied: a reply was sent. Closed: done. Spam: set aside.',
      body: 'A message starts Open. Move it to In progress while you handle it. Sending a reply marks it Replied; Closed means nothing more is needed. Spam is set aside, by the bot check, by its wording or by an admin, and the reason shows next to the tag. Replied, closed and spam record who did it.',
    },
    'send-failed': {
      label: 'Send failed',
      tip: 'An email for this message could not be sent after several attempts. Retry it on the message.',
      body: 'Each message sends an acknowledgment to the sender and a copy to the support inbox, and each reply is an email too. When one still fails after its retries, the message gets this tag and the Send failed view lists it. Retry it from the message’s Details or from the reply in the thread.',
    },
    message: {
      label: 'Message',
      tip: 'Who wrote, their email, the topic, when it came in, and what they wrote.',
      body: 'The message as the sender wrote it, with their name and email, the topic they chose and when it arrived, in your time zone. The tags show its status and whether an email failed.',
    },
    thread: {
      label: 'Notes and replies',
      tip: 'Replies sent to the sender and internal notes, oldest first, with who wrote each.',
      body: 'Replies have a solid border and were emailed to the sender; each shows whether its email was delivered. Notes have a dashed border and are only for the team.',
    },
    manage: {
      label: 'Manage',
      tip: 'Change the status, take the message, mark it read or unread, mark it spam or delete it.',
      body: 'Assigning it to yourself tells the team you are on it. Marking it spam or not spam moves it in or out of the Spam view. Spam and delete each offer Undo for a few seconds.',
    },
    reply: {
      label: 'Reply by email',
      tip: 'Sends your reply from the platform address, in the language you pick, with their message quoted.',
      body: 'The reply is queued and sent from the platform address; the sender can answer it. Pick the language they read: it defaults to the one they wrote in. Sending a reply marks the message Replied.',
    },
    note: {
      label: 'Internal note',
      tip: 'A note for the team. The sender never sees it.',
      body: 'Use notes to hand over, record what you checked or explain a decision. Notes appear in the thread with a dashed border.',
    },
    details: {
      label: 'Details',
      tip: 'The language, the page it was sent from, the bot check, the account if signed in, and the emails it sent.',
      body: 'Everything known about how the message arrived: its language and page, whether the sender was signed in, the bot check result, why it was marked spam, and whether the acknowledgment and support inbox emails went out, with a retry when one failed.',
    },
  },
};

export default contact;
