/** Card and sign help for the Newsletter, English (`newsletter.*` in lib/help/ids.ts); newsletter.ar.ts has the same keys. */
const newsletter = {
  area: {
    title: 'Newsletter',
    intro: 'People sign up on www and confirm by email. Write an issue in English and Arabic, then send it: each confirmed subscriber gets it in their language, with an unsubscribe link.',
  },
  items: {
    confirmed: {
      label: 'Confirmed',
      tip: 'Subscribers who confirmed by email. An issue goes to them, each in their language.',
      body: 'Only confirmed subscribers get issues; the Send button says how many that is.',
    },
    pending: {
      label: 'Waiting for confirmation',
      tip: 'People who signed up but have not opened the confirmation email yet. They get no issues until they confirm.',
      body: 'The Subscribers tab shows whether each one’s confirmation email was sent.',
    },
    unsubscribed: {
      label: 'Unsubscribed',
      tip: 'People who used the unsubscribe link. They get no more issues.',
      body: 'Erasing a subscriber deletes the address and its delivery records for good, for example after a privacy request.',
    },
    editor: {
      label: 'Issue draft',
      tip: 'The subject and text of the issue in both languages. Save it as a draft, or send it once both languages are filled in.',
      body: 'Plain text: an empty line between paragraphs, and a line with only an https:// address becomes a link. A sent issue cannot be edited or recalled.',
    },
    issue: {
      label: 'Sent issue',
      tip: 'An issue that is sending or sent: its delivery counts, and its text in both languages.',
      body: 'Not sent counts emails that failed after several tries; send them again from the Errors page. Test addresses are never emailed.',
    },
    'issue-status': {
      label: 'Issue status',
      tip: 'Draft (grey): not sent yet. Sending (amber): emails are going out. Sent (green): every email has been tried.',
      body: 'The delivery counts update while an issue is sending. A sent issue cannot be edited or recalled; emails that failed are sent again from the Errors page.',
    },
    'confirm-status': {
      label: 'Confirmation email',
      tip: 'Whether the confirmation email went out: queued, sent, a test address that is never emailed, or not sent. Not sent shows its reason here.',
      body: 'A confirmation email that could not be sent is listed on the Errors page. The person gets no issues until they confirm, so check here when someone says they never got one.',
    },
  },
};

export default newsletter;
