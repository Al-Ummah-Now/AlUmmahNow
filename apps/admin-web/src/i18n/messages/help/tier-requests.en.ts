/** Card and sign help for Tier requests, English (`tier-requests.*` in lib/help/ids.ts); tier-requests.ar.ts has the same keys. */
const tierRequests = {
  area: {
    title: 'Tier requests',
    intro: 'Users ask for a tier on the Upgrade page. Approving gives them the tier at once; either way they are told in the app and by email.',
  },
  items: {
    mode: {
      label: 'Upgrade page',
      tip: 'Whether users can ask for a tier on the Upgrade page.',
      body: 'When a payment provider is on, the Upgrade page sells tiers and requests are off. With no provider on, it shows the request form while requests are allowed; with requests off too, users see no Upgrade page or link to it.',
    },
    status: {
      label: 'Request status',
      tip: 'Pending, Approved, Declined or Withdrawn.',
      body: 'Withdrawn means the user cancelled the request before anyone decided. A declined request shows the reason, if one was given.',
    },
    email: {
      label: 'Email',
      tip: 'Whether the email about the decision went out.',
      body: 'Queued and Sent are normal. A test address means it went to the test inbox. Email off means these emails are off for this user, and No email address means the account has none. Failed is listed on the Errors page.',
    },
  },
};

export default tierRequests;
