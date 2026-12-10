/** Card and sign help for Profile emails, English (`profile-emails.*` in lib/help/ids.ts); profile-emails.ar.ts has the same keys. */
const profileEmails = {
  area: {
    title: 'Profile emails',
    intro: 'Compares the email stored on profiles and their channels with the sign-in accounts. Only super admins open it.',
  },
  items: {
    run: {
      label: 'Run',
      tip: 'One check or repair: when it ran, who started it, its status and its counts.',
      body: 'A check changes nothing. A repair writes the account email on profiles that differ and removes it from channels that have a copy. Show the report to see each record. A failed run can be retried.',
    },
  },
};

export default profileEmails;
