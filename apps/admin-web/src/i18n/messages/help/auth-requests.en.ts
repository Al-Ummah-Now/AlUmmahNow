/** Card and sign help for Requests to auth, English (`auth-requests.*` in lib/help/ids.ts); auth-requests.ar.ts has the same keys. */
const authRequests = {
  area: {
    title: 'Requests to auth',
    intro: 'Requests sent to the auth admins to act on a person’s account itself (suspend, delete, sign out everywhere, reset the password): their delivery and the auth admins’ decision.',
  },
  items: {
    list: {
      label: 'Requests',
      tip: 'Every request sent to the auth admins, newest first: when, for whom, what was asked, its status and the decision note.',
      body: 'Bans and deletions in the videos admin only affect videos; the account itself belongs to auth. A request asks the auth admins to act, and they decide. Filter to “needs attention” to see the requests that need a videos admin.',
    },
    status: {
      label: 'Request status',
      tip: 'Pending: waiting for the auth admins. Info requested: they asked a question. Approved, Rejected or Actioned: their decision.',
      body: 'Once auth has the request, this shows its answer, read back from auth every few minutes. Actioned means the account change was made; Info requested means the auth admins need more from you, and the decision note says what.',
    },
    delivery: {
      label: 'Delivery',
      tip: 'Sending: on its way to auth, retried if needed. Failed: it never got there and needs a videos admin.',
      body: 'A request is queued and sent to auth with retries. While it is sending, the attempts and last error show on the request. When every attempt fails it shows Failed and the page counts it as needing attention.',
    },
    'needs-attention': {
      label: 'Needs attention',
      tip: 'Auth has the request, but its status could not be read back. The status shown may be out of date.',
      body: 'The status is read from auth regularly. When that read fails and the request is not finished yet, the red mark says so. It clears by itself on the next good read.',
    },
    'user-requests': {
      label: 'Auth account requests',
      tip: 'Ask the auth admins to act on this person’s account, and see every request made for it.',
      body: 'Only admins may send a request: pick what to ask, a reason category and a reason. The history lists each request with its status, who asked and when, and the auth admins’ note.',
    },
  },
};

export default authRequests;
