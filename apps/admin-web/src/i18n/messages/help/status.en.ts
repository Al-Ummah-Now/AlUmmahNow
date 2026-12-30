/** Card and sign help for the Status page, English (`status.*` in lib/help/ids.ts); status.ar.ts has the same keys. */
const status = {
  area: {
    title: 'Status',
    intro: 'What the public status page shows: the latest automatic checks, and the incidents and scheduled maintenance you post there in English and Arabic. Subscribers get each post and update by email or webhook.',
  },
  items: {
    new: {
      label: 'Post to the status page',
      tip: 'Post an incident or schedule maintenance, in English and Arabic, with the components it affects. It shows on the public page within a minute.',
      body: 'Times are entered in your device’s time zone; the public page shows them in UTC. Components marked admin only never appear publicly, so an incident that affects only them stays on this page.',
    },
    incident: {
      label: 'Incident or maintenance',
      tip: 'One incident or maintenance: its type, status, impact and affected components, with its updates newest first.',
      body: 'Post an update to change its status or tell people what is happening; subscribers get each update. Deleting it removes it from the public page and its feeds, and you can restore it for {#30} days.',
    },
    places: {
      label: 'Where the databases run',
      tip: 'The data centre that answered for each database when this page opened.',
      body: 'Pages open faster when the API runs near its databases. Opening this page asks each database one trivial question and shows which data centre answered; nothing is stored. “Unknown” means the database did not answer in time or did not say; open the page again.',
    },
    checks: {
      label: 'Automatic checks',
      tip: 'The latest result of the automatic check on every component, public and internal, with its {#90}-day uptime.',
      body: 'Each component is checked every few minutes. A state changes only after two checks in a row agree, and an outage alerts admins on the Errors page. Internal components are checked the same way but never shown publicly.',
    },
    state: {
      label: 'Component state',
      tip: 'Green: operational. Amber: degraded performance or a partial outage. Red: a major outage.',
      body: 'Since says when the component entered this state. Last result is the check’s own message, in English.',
    },
    uptime: {
      label: '{#90}-day uptime',
      tip: 'The share of checks in the last {#90} days that were not outages.',
      body: 'A major outage counts in full, a partial outage counts as {#30}% down, and degraded performance counts as up. A dash means the component has no checks in that time yet.',
    },
    subscriptions: {
      label: 'Subscriptions',
      tip: 'Who gets status updates: email subscribers, webhooks, and the notifications sent to them.',
      body: 'Each incident or maintenance with a public component, and each update to it, is sent within a minute or two. Internal-only incidents are never sent. A notification with failed deliveries can be sent again from here.',
    },
    confirmed: {
      label: 'Confirmed',
      tip: 'Email subscribers who confirmed their address. They get every public incident and update.',
      body: 'Addresses are not shown here. To remove one, for example after a deletion request, enter it under Remove an email address.',
    },
    pending: {
      label: 'Waiting for confirmation',
      tip: 'People who subscribed but have not confirmed by email yet. They get nothing until they confirm.',
      body: 'Unconfirmed addresses are deleted after {#7} days. They can subscribe again from the public status page.',
    },
    'webhook-secret': {
      label: 'Signing secret',
      tip: 'The new webhook’s signing secret. Copy it now: it is shown only once.',
      body: 'The receiver uses it to check that each update really came from the status page. If it is lost, delete the webhook and add it again.',
    },
    'delivery-state': {
      label: 'Last delivery',
      tip: 'Green: delivered. Red: failed. Grey: queued, or skipped because there was nothing to send, for example when the incident was deleted.',
      body: 'Failed deliveries are retried, then listed on the Errors page. Delivered (test address) means a test address on a test environment, which is never really sent to.',
    },
    failed: {
      label: 'Failed',
      tip: 'Red when some deliveries of this notification failed after their retries.',
      body: 'Send failed again queues just the failed deliveries once more.',
    },
    deleted: {
      label: 'Deleted',
      tip: 'Incidents and maintenance deleted in the last {#30} days. Restore one to show it on the public page again.',
      body: 'After {#30} days a deleted item is removed for good. Delete permanently now removes it and its updates at once.',
    },
  },
};

export default status;
