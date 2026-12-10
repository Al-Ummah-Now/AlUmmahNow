/** Card and sign help for the Audit log, English (`audit.*` in lib/help/ids.ts); audit.ar.ts has the same keys. */
const audit = {
  area: {
    title: 'Audit log',
    intro: 'Every change made in the videos admin: who did it, to what, and when. What the filters do and what its tags mean.',
  },
  items: {
    filters: {
      label: 'Filters',
      tip: 'Narrow the log by person, area, action, item and dates.',
      body: 'Pick a person to see only what they did, an area or an action to see one kind of change, an item to see everything done to it, and a date range. Clear removes every filter. The filters stay in the address, so a filtered log can be shared.',
    },
    undone: {
      label: 'Undone',
      tip: 'This entry is an Undo: it put back what the payments change just before it had set.',
      body: 'Payments settings offer Undo for a few seconds after a change. Pressing it is a change of its own, logged with this tag, and the earlier entry stays so the history is complete.',
    },
  },
};

export default audit;
