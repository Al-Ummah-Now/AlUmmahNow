/**
 * Card and sign help for Review alerts, English. One entry per id in lib/help/ids.ts
 * (`review-alerts.*`); review-alerts.ar.ts has the same keys.
 */
const reviewAlerts = {
  area: {
    title: 'Review alerts',
    intro: 'Who the {brand} Admin app alerts when a video is held for review, and when it escalates: the rota, how fast decisions are made, and the staff devices that get the alerts.',
  },
  items: {
    settings: {
      label: 'Alerts and on-call rota',
      tip: 'Whether alerts are sent, when they escalate, the owners alerted at the second escalation, and who is on call when.',
      body: 'Everyone turns the alerts on for themselves in the app; they are off until then, and nobody gets more than one an hour. Off here sends nothing to anyone, but the queue still records the timings. Escalation: an item nobody claims within the first time alerts every reviewer on the rota, and within the second time the senior reviewers and the owners too. The rota lists each reviewer’s shifts in their own time zone; someone who is not on it is alerted at once. Nobody is alerted about items with a minor present, or escalations: they are only in the queue. A paused reviewer gets no alerts at all.',
    },
    timings: {
      label: 'Time to decision',
      tip: 'Per day (UTC), how long held videos waited to be claimed and to be decided: the median and the {#90}th percentile.',
      body: 'Each row is a day. “To claim” is from the moment a video is held until a reviewer takes it; “to decision” is until it is approved or rejected. The median is the typical wait; the {#90}th percentile is the wait only the slowest tenth went past.',
    },
    devices: {
      label: 'Staff devices',
      tip: 'The apps a staff member has registered for alerts. Signing out a lost device stops its alerts at once.',
      body: 'Pick a staff member to see their registered apps, the platform and the app version. Signing a device out removes it, so it gets no more alerts.',
    },
  },
};

export default reviewAlerts;
