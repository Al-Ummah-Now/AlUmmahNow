/** Card and sign help for Approvals, English (`approvals.*` in lib/help/ids.ts); approvals.ar.ts has the same keys. */
const approvals = {
  area: {
    title: 'Approvals',
    intro: 'Changes that need someone else’s approval before they take effect, and the rules that say who approves what.',
  },
  items: {
    status: {
      label: 'Request status',
      tip: 'Where the request is: waiting, approved, taking effect, in effect, or stopped (rejected, withdrawn, expired, out of date, failed).',
      body: 'A request waits for its approvals until its deadline. Once approved it takes effect and shows In effect. It stops when someone rejects it, the person who asked withdraws it, the deadline passes (Expired), or what it changes was changed another way first (Out of date). Couldn’t take effect means it was approved but applying it failed; an admin can retry.',
    },
    reason: {
      label: 'Reason',
      tip: 'Why the person who asked wants this change, in their words.',
      body: 'Every request carries a reason, so approvers can judge it without asking.',
    },
    changes: {
      label: 'What changes',
      tip: 'Each field the request changes, with its value now and the value it asks for.',
      body: 'Only the changed fields show at first; “Show all fields” lists every field of the item. Nothing changes until the request is approved.',
    },
    actions: {
      label: 'Your actions',
      tip: 'Approve, reject, withdraw, retry or comment, as far as you may. If you can’t approve, it says why.',
      body: 'The buttons follow the rule: you cannot approve your own request, a change about yourself, or a step you already took, and money changes never go to tech staff or the platform owner. The reasons show above the buttons.',
    },
    steps: {
      label: 'History',
      tip: 'Every step of the request, oldest first: who asked, approved, rejected, commented or tried again, and when it took effect.',
      body: 'A step confirmed with a passkey says so. Comments appear here with their text, and so do the moments it took effect, failed, expired or went out of date.',
    },
    rules: {
      label: 'Approval rules',
      tip: 'Who must approve each kind of change in this area, and the minimum no rule can go below.',
      body: 'Each row is one kind of change: how many approvals it needs and from whom. Changing a rule is itself a request that someone else approves. History lists the earlier versions of a rule.',
    },
    'rule-scope': {
      label: 'Rule scope',
      tip: 'Which item the rule covers. All: every item of this kind; a name: only that one.',
      body: 'Some kinds of change, such as turning a feature on or off, can have a rule for one item that replaces the general rule for it.',
    },
    'rule-history': {
      label: 'Earlier versions',
      tip: 'Every version of this rule, newest first, with the request that changed it.',
      body: 'Each version shows what the rule required then and links to the request that approved the change.',
    },
  },
};

export default approvals;
