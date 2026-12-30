/** Card and sign help for the Media pages, English (`media.*` in lib/help/ids.ts); media.ar.ts has the same keys. */
const media = {
  area: {
    title: 'Media',
    intro: 'How videos are encoded, stored and played: Bunny and R2, processing, delivery, backfills, stale uploads and the checks that keep them healthy.',
  },
  items: {
    'background-check': {
      label: 'Background check',
      tip: 'A regular check of videos that are not ready yet: how many it looked at and which need you.',
      body: 'The check runs by itself. It looks at videos that are not ready and starts a check on the ones that need one. Videos that need a re-upload, stalled or failed are counted here; the Processing page lists them.',
    },
    'transcoder-now': {
      label: 'Transcoder now',
      tip: 'R2 transcodes running and waiting right now, and the range of how many may run at once.',
      body: 'Updates live while the page is open. Running is how many containers are encoding now; waiting is how many jobs are queued. The range is the minimum and maximum set under Concurrent transcodes on the Providers page.',
    },
    speed: {
      label: 'Speed',
      tip: 'How long an upload takes to become playable on R2 and on Bunny, and how many transcodes ran, finished or failed.',
      body: 'Times are averages over the chosen period, from upload to playable. A failed count above zero is worth a look on the Processing and Troubleshooting pages.',
    },
    playback: {
      label: 'Playback',
      tip: 'How plays went on each source, measured by the player: startup time, rebuffering, bitrate, errors and fallbacks.',
      body: 'Every play reports its startup time, how much of it was spent rebuffering, the bitrate and any error. Fallbacks count R2 plays that had to switch to Bunny. Lower startup, rebuffering and errors are better. The charts show the same measures day by day.',
    },
    'startup-chart': {
      label: 'Startup per day',
      tip: 'Average time from pressing play to the first frame, per day, for Bunny and R2.',
      body: 'Each point is one day’s average in seconds. Hover, focus or tap a point to read it; the arrow keys move between days. A day with no plays is a gap. Open the table under the chart for every value.',
    },
    'rebuffer-chart': {
      label: 'Rebuffering per day',
      tip: 'Share of watch time spent waiting for the video to load, per day, for Bunny and R2.',
      body: 'Each point is one day’s share, as a percentage. Lower is better. Hover, focus or tap a point to read it; the arrow keys move between days. A day with no plays is a gap.',
    },
    'qoe-live': {
      label: 'Playback now and in the last hour',
      tip: 'Plays going on now on each source, and how they went over the last hour.',
      body: 'Live from the players, within seconds. The figures show how many plays are on Bunny and on R2 now; the charts show the last hour in short steps. Use it after changing delivery settings to see the effect at once.',
    },
    'qoe-chart': {
      label: 'Playback chart, last hour',
      tip: 'One playback measure for Bunny and R2 over the last hour, step by step.',
      body: 'Each point is one step of a few minutes. Times are in UTC. Hover, focus or tap a point to read its value with its unit; the arrow keys move between the points.',
    },
    sources: {
      label: 'Bunny and R2 lines',
      tip: 'Bunny is the solid line with circles; R2 is the dashed line with squares.',
      body: 'The two sources differ by line style and marker as well as colour, so they can be told apart without colour.',
    },
    cost: {
      label: 'Cost',
      tip: 'What the R2 path used in this period, and what each source would cost a month at three sizes of the site.',
      body: 'The figures use the media prices from Costs › Settings › Rates. The projections show small, medium and large volumes of uploads and viewing; each total says whether it stays within the cap or goes over it.',
    },
    fits: {
      label: 'Within or over the cap',
      tip: 'Whether this monthly projection stays within the media budget cap.',
      body: 'Green means the projected month stays within the cap; red means it would go over. The words say the same, so the colour is never the only sign.',
    },
    'transcode-status': {
      label: 'Transcode status',
      tip: 'Where an R2 transcode is: queued, transcoding, waiting to retry, ready, failed or canceled.',
      body: 'A transcode waits in the queue, then a container encodes it. When a start or an attempt fails it is retried by itself. Failed means every attempt failed; open Troubleshooting for the reason and the log lines.',
    },
    'processing-state': {
      label: 'Processing state',
      tip: 'Where this video’s processing is, on Bunny and R2, in plain words.',
      body: 'Uploading and queued are normal while a video is new. Stalled means nothing has moved for a while; Needs re-upload means the file never fully arrived. Ready on Bunny only and R2 failed, plays from Bunny mean viewers can watch it, but the R2 copy is missing. The next step beside it says what to do.',
    },
    'retry-results': {
      label: 'Retry processing: what happened',
      tip: 'The result of the retries you just started, one line per video.',
      body: 'Each line says what the retry did: queued the transcode again, checked Bunny again, or could not retry and why, for example when the file never finished uploading. Dismiss the card once you have read it.',
    },
    'sync-preview': {
      label: 'Sync preview',
      tip: 'What Bunny reports for these videos and what a sync would change. Nothing has changed yet.',
      body: 'Check the list, then Apply sync to update our records from Bunny, or Cancel to leave them as they are.',
    },
    troubleshooting: {
      label: 'Transcode troubleshooting',
      tip: 'Why an R2 transcode is waiting or failing: each job, the containers, the queue and the latest log lines.',
      body: 'Updates while the page is open. The figures show how many containers are in use, their health and the queue. Each job shows its state, attempts and the last error. From a failure you can retry the job or open the video. Studio exports that wait are listed below the jobs with the reason; one channel runs up to {#3} at once.',
    },
    'playback-failure-videos': {
      label: 'Videos players could not play',
      tip: 'Every video a player gave up on in the last {#30} days, with how often real viewers and bots hit it and what the CDN answered.',
      body: 'A player that cannot load a video source reports it, with the request it made and the answer. Each report is classed as a real viewer (signed-in people always are), a bot or crawler, or an unknown client. Videos real viewers hit come first and raise an Errors item; videos only bots hit are listed here and raise nothing. Open a video for every kept attempt, newest {#20} of the last {#30} days.',
    },
    uploads: {
      label: 'Uploads',
      tip: 'Every upload that goes on now or ended in the last {#14} days: how far it came, how fast it moves and why it stopped.',
      body: 'The upload that moved last comes first. “Arrived” is what is saved here: after a break the upload goes on from there. “Interrupted” counts how often the upload was interrupted and its app came back to go on: a lost connection, a closed app, and also a pause its creator chose. A high number means a poor line or many pauses, not a fault here. An upload without data for {#14} days is removed only while automatic deletion is on in Stale uploads; only then do the details name a day, and its creator is told {#2} days before.',
    },
    'upload-state': {
      label: 'Upload state',
      tip: 'Uploading: data came in the last {#2} minutes. Waiting: the device is offline or closed. Stopped: it will not go on by itself. Uploaded: all of it is here.',
      body: '“Uploading” moves and “Uploaded” is complete. “Waiting” waits for the creator’s device and needs nothing from you: the upload goes on when the device is back. “Stopped” has a reason in the details, the same sentence its creator reads.',
    },
    'bunny-send': {
      label: 'Copy to Bunny',
      tip: 'Bunny lost this upload, so it gets the whole file again from our own storage.',
      body: 'Bunny sometimes drops an upload before it is complete. Nobody has to start again: the upload goes on into our storage, and Bunny gets the file from there afterwards. The creator sees normal processing meanwhile. Trouble at Bunny is tried again for about a day; after that it is on the Errors page too, and Retry goes on from what Bunny already has.',
    },
    'playback-quiet': {
      label: 'Quiet',
      tip: 'Only bots and crawlers failed on this video: no Errors item was raised.',
      body: 'Crawlers and link-preview bots often fail on signed video addresses that real viewers play fine. Their failures are kept so you can read them, but they never flag the video.',
    },
    'hdr-check': {
      label: 'Videos with HDR colors',
      tip: 'Finds videos whose colors can look washed out or blown out, and re-encodes the ones you choose.',
      body: 'The check only reads; it changes nothing. Re-encoding makes the chosen videos again from their kept originals, in standard color. Videos that were deleted or are already encoding again cannot be chosen.',
    },
    'mp4-missing': {
      label: 'Make missing MP4s',
      tip: 'Makes the single MP4 file X and search engines need, for public videos that do not have one yet, most viewed first.',
      body: 'Super admins only. Each video gets one background job that copies its existing video into an MP4 (no new encode). Safe to press twice: a run that is going is shown instead, and no video is queued twice. Done, Failed and Waiting count the jobs as they finish; each failure is an Errors page item with Retry.',
    },
    'hdr-now': {
      label: 'Since the check',
      tip: 'What happened to this video since the check: encoding, encoded again or deleted.',
      body: 'A video with this tag no longer shows the HDR rendition the check found, so it cannot be chosen again.',
    },
    providers: {
      label: 'Providers',
      tip: 'Turn each video provider on or off and see its health.',
      body: 'A provider that is off takes no uploads and plays nothing; videos it already holds stay where they are. Channel overrides send one channel to chosen providers.',
    },
    'provider-health': {
      label: 'Provider health',
      tip: 'Healthy, Unhealthy or Not checked yet, from regular checks and players falling back.',
      body: 'A provider becomes unhealthy after several failed checks in a row or many player fallbacks in a short time. While unhealthy it is moved out of first place for a while, so viewers play from the next provider.',
    },
    'r2-limit': {
      label: 'Concurrent transcodes',
      tip: 'How many R2 transcodes may run at once: a minimum, and a maximum used while jobs wait.',
      body: 'While jobs wait, one more transcode is allowed each time one starts or finishes, up to the maximum, and it goes back to the minimum once nothing waits. A change applies within a minute; running transcodes are never stopped. The minimum is a limit, not containers kept running.',
    },
    'backfill-overview': {
      label: 'This environment',
      tip: 'How many videos have no R2 copy yet, and how much video that is.',
      body: 'A backfill copies these videos from Bunny to R2. If Bunny could not be read, the copies are not counted.',
    },
    'backfill-new': {
      label: 'New backfill',
      tip: 'Pick which videos to copy to R2. You see a cost estimate first; nothing is copied until you press Start.',
      body: 'Choose every video, one channel, a range of upload dates or single videos. Leave out the ones that already have a ready R2 copy. The estimate uses their real sizes.',
    },
    'backfill-runs': {
      label: 'Recent runs',
      tip: 'Earlier backfills with their status. Open one to see its videos.',
      body: 'A run shows its scope, when it started and its status. Open it to follow its progress or act on it.',
    },
    'backfill-run': {
      label: 'Run',
      tip: 'One backfill: its estimate, progress, spending and the state of each video.',
      body: 'Check the estimate, then start the run. While it runs, the bars show how many videos finished and how much of the budget cap is spent. You can pause or cancel it.',
    },
    'run-status': {
      label: 'Run status',
      tip: 'Estimating, Ready to start, Running, Paused, Done, Canceled, Stopped at the budget cap or Estimate failed.',
      body: 'A run first estimates its cost and waits for you to start it. Stopped at the budget cap means the next video would have gone over the cap: raise the cap in Settings to go on.',
    },
    'run-progress': {
      label: 'Videos finished',
      tip: 'How many of the run’s videos are finished.',
      body: 'The bar fills as videos are copied, transcoded and verified, or left out. The words above it give the numbers.',
    },
    'run-budget': {
      label: 'Budget used',
      tip: 'How much of the run’s budget cap is spent.',
      body: 'The bar turns red near the cap. The run stops before a video would go over it.',
    },
    'item-state': {
      label: 'Video state',
      tip: 'Where a video of the run is: waiting, copying, transcoding, verifying, verified, failed, left out or canceled.',
      body: 'Each video is copied from Bunny, transcoded on R2, then verified. Verified videos can be played from R2 first and later removed from Bunny. Left out means it did not need a copy or could not have one.',
    },
    'backfill-settings': {
      label: 'Run settings',
      tip: 'How many videos are worked on at once, the pause between them, and the budget cap.',
      body: 'Changes apply to the rest of the run. Raise the budget cap to continue a run that stopped at it.',
    },
    'backfill-flip': {
      label: 'Play R2 first',
      tip: 'Play videos from R2 first, for one channel or everywhere. Bunny stays the fallback.',
      body: 'Uses the same provider settings as the Delivery page. A video without a ready R2 copy keeps playing from Bunny. To flip single videos, select verified videos in a run. Each change can be undone.',
    },
    'backfill-library': {
      label: 'Library retirement status',
      tip: 'See how many videos in this library are verified on R2, scheduled for removal, removed, or failed.',
      body: 'Check the removal list for individual videos and retry failed removals. For a legacy library, you can schedule verified videos for removal after a grace period or cancel scheduled removals.',
    },
    'backfill-retire': {
      label: 'Retire a Bunny library',
      tip: 'Schedules verified videos to be deleted from an old Bunny library after a grace period.',
      body: 'A separate step from the backfill. Only videos verified on R2 are scheduled, and each is deleted from Bunny only if it is still verified when its grace period ends. Bunny library settings are never changed. Scheduled removals can be canceled.',
    },
    library: {
      label: 'Bunny library',
      tip: 'Current uploads: the library new uploads go to. Legacy: an older library.',
      body: 'The current uploads library cannot be retired; a legacy one can, once its videos are verified on R2.',
    },
    'removal-status': {
      label: 'Removal status',
      tip: 'Scheduled, Removing, Removed, Canceled or Failed.',
      body: 'A failed removal shows its error and can be retried.',
    },
    formats: {
      label: 'Format backfill',
      tip: 'Sorts every video into Shorts or videos, filling in sizes from Bunny where they are missing.',
      body: 'It runs in the background with retries. A dry run only counts. Videos it cannot classify are listed under Need a decision.',
    },
    reaper: {
      label: 'Automatic clean-up',
      tip: 'Deletes stale uploads by itself: placeholders whose file never arrived, and Bunny videos with no record.',
      body: 'In Dry run it only records what it would delete. In Live, confirmed items are deleted at Bunny and hidden here, with a backup in the audit log. Ready videos are never deleted.',
    },
    'reaper-mode': {
      label: 'Clean-up mode',
      tip: 'Dry run: nothing is deleted. Live: confirmed items are deleted.',
      body: 'Switch the mode in this card. Each change is recorded with who made it and when.',
    },
    'thumbnail-shapes': {
      label: 'Thumbnail shapes',
      tip: 'Finds thumbnails whose shape does not match the video, and fixes the automatic ones.',
      body: 'It also runs every day. Check first: nothing changes. Fix thumbnails replaces wrong-shape automatic frames with Bunny’s own thumbnail; custom and imported thumbnails are only flagged.',
    },
  },
};

export default media;
