/** Card and sign help for the Live streaming page, English (`live-streaming.*` in lib/help/ids.ts); live-streaming.ar.ts has the same keys. */
const liveStreaming = {
  area: {
    title: 'Live streaming',
    intro: 'Which provider takes each new live stream, Bunny or self-hosted, and how the two compare.',
  },
  items: {
    failover: {
      label: 'Failover',
      tip: 'When one provider fails to start a stream, use the other one.',
      body: 'Turn it on so a creator who goes live is not stopped by one provider’s problem. Each failover is recorded and counted in the comparison.',
    },
    routing: {
      label: 'Routing',
      tip: 'How new streams are assigned: round-robin, a weighted split, or one provider only.',
      body: 'Round-robin alternates between the two providers. A weighted split sends a set share to each. Only Bunny or Only self-hosted send every new stream to one. It applies to new streams only.',
    },
    provider: {
      label: 'Provider',
      tip: 'One live provider: whether it takes new streams, how many are live now, its limits and its rates.',
      body: 'Drain stops new streams going to it while the current ones finish. An empty limit means no limit; at the limit, new streams go to the other provider. The list-price rates are used to estimate cost; correct them when the bill differs.',
    },
    available: {
      label: 'Availability',
      tip: 'Whether this provider can take streams in this environment.',
      body: 'Not available means it is not set up here, or access to it is still pending. Routing skips a provider that is not available.',
    },
    selfhosted: {
      label: 'Self-hosted options and QoE',
      tip: 'Settings for the self-hosted provider: low latency, idle timeout, replays and playback-quality reports.',
      body: 'Low latency uses shorter segments and a shorter playlist. A session ends after the idle timeout without a segment. Recording keeps the segments and publishes a replay when the session ends. The QoE sample rate is the share of viewers whose players report playback quality.',
    },
    overrides: {
      label: 'Channel overrides',
      tip: 'Send every new stream of a channel to one provider.',
      body: 'Use it for a test or a creator’s request. The override wins over the routing above until you remove it.',
    },
    sessions: {
      label: 'Sessions',
      tip: 'Recent live sessions: provider, channel, when they ran and why they went where they did.',
      body: 'Each session shows the provider it used and why: the routing, a channel override, a move by an admin, a reroute when the other provider was off, draining or full, or a failover. Use Show to filter them.',
    },
    test: {
      label: 'QA test',
      tip: 'A session started by an automated test, not by a creator.',
      body: 'The comparison leaves test runs out unless you tick Include QA test runs.',
    },
    compare: {
      label: 'Comparison',
      tip: 'Both providers side by side over the period: latency, rebuffering, failovers and estimated cost.',
      body: 'The estimated cost uses the rates in the provider cards. The charts show the same measures day by day.',
    },
    'compare-chart': {
      label: 'Comparison chart',
      tip: 'One measure per day for each provider: latency, rebuffer ratio or cost per viewer-hour.',
      body: 'Hover, focus or tap a point to read the provider, the day and the value with its unit; the arrow keys move between the points. A day without data is a gap. The table under the chart lists every value.',
    },
    'providers-colours': {
      label: 'Provider lines',
      tip: 'Bunny is the solid line; self-hosted is the dashed line.',
      body: 'The two providers differ by line style as well as colour, so they can be told apart without colour.',
    },
    history: {
      label: 'History',
      tip: 'Changes to these settings: what changed, who changed it and when.',
      body: 'Every change on this page is recorded here, newest first.',
    },
  },
};

export default liveStreaming;
