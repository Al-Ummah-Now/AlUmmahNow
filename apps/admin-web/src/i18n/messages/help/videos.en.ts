/** Card and sign help for the Videos pages, English (`videos.*` in lib/help/ids.ts); videos.ar.ts has the same keys. */
const videos = {
  area: {
    title: 'Videos',
    intro: 'Every uploaded video: its processing, where it plays from, its details, and what admins can change on it.',
  },
  items: {
    'duplicate-filters': {
      label: 'Duplicate filters',
      tip: 'Narrow matches by channel and confidence.',
      body: 'Choose within-channel or cross-channel matches. On the Trash tab, you can filter by channel.',
    },
    'duplicate-confidence': {
      label: 'Match confidence',
      tip: 'Exact, likely and possible matches reflect the strength of the evidence.',
      body: 'Exact matches share a content hash or import source. Likely and possible matches use other clues, such as upload fingerprints, titles, durations or images. Compare the videos before deciding what to keep.',
    },
    status: {
      label: 'Video status',
      tip: 'Where the upload is: Initiated, Uploading, Processing, Ready or Failed.',
      body: 'Initiated: the creator started an upload but no file arrived yet. Uploading: the file is on its way. Processing: the file arrived and is being encoded. Ready: it can be watched. Failed: processing stopped; the Processing card says why and what you can do.',
    },
    checks: {
      label: 'Moderation check',
      tip: 'What the automatic checks said about this video: its text, and its picture and sound.',
      body: 'Two checks that know nothing of each other. AI moderation reads the title and description. Videos in review looks at the picture and listens to the sound. Each line says whether that check passed, found something or did not run, and why. If one passed, that says nothing about the other. The link opens the check itself.',
    },
    visibility: {
      label: 'Visibility',
      tip: 'Public: anyone can find and watch it. Private: it is not shown to the public.',
      body: 'The creator chooses whether the video is public or private; you can change it in the Edit card. A public video can still be hidden from viewers when it is unpublished, removed by moderation, or its channel or owner is suspended: then it also has the Hidden tag.',
    },
    hidden: {
      label: 'Hidden',
      tip: 'Viewers can’t see this video. The notice at the top of the page says why.',
      body: 'A video is hidden when an admin unpublished it, moderation removed it, its channel is suspended or its owner is banned. Its owner still sees it. It shows again once every reason is gone, for example when the channel is unsuspended or you republish it.',
    },
    tag: {
      label: 'Tag',
      tip: 'A tag the creator added to the video.',
      body: 'Tags are words the creator adds to describe the video. They are shown here as the creator wrote them.',
    },
    'copy-status': {
      label: 'Copy status',
      tip: 'Whether this provider holds a playable copy of the video: Waiting, Processing, Ready or Failed.',
      body: 'A video can be stored and played by more than one provider. Each provider’s copy has its own status. Only a Ready copy can play. Plays from shows which providers viewers get it from, by the Delivery settings, the channel override or a pin on this video.',
    },
    preview: {
      label: 'Preview',
      tip: 'Plays the video the way viewers get it.',
      body: 'Use it to check what viewers see, or what a report is about. If it does not play, look at the Processing and Providers cards.',
    },
    processing: {
      label: 'Processing',
      tip: 'How the upload was encoded, size by size, with Bunny and R2 side by side.',
      body: 'Shows the video’s status, why processing failed if it did, and each encoded size (resolution) for Bunny and for R2. Stuck and failed uploads are what to look for here. If your role manages media, you can transcode it to R2 from here.',
    },
    providers: {
      label: 'Providers',
      tip: 'Which providers hold a copy of this video and which one it plays from.',
      body: 'Each provider’s copy and its status, then where the video plays from: the Delivery settings, its channel’s override, or a pin set here for this one video. Pin playback when one copy is broken; follow the settings again to undo it.',
    },
    captions: {
      label: 'Captions',
      tip: 'Every transcription, translation and uploaded caption file of this video, with its version ID.',
      body: 'Each one is a version of its language, with its own number and ID. Viewers get at most one version per language: the one marked Published. The others belong to the channel only. Copy the version ID when you follow up on a report or a job.',
    },
    collaborations: {
      label: 'Collaborators',
      tip: 'Channels named on this video, with the state of each invitation.',
      body: 'The owner channel invites other channels; each one is named once it accepts. Removing a credit takes the name off the video and the video off that channel’s page. Both channels are told, with your reason, and it is kept in the audit log. The video itself does not change.',
    },
    'collaboration-state': {
      label: 'Invitation state',
      tip: 'Accepted: viewers see the name. Waiting: not answered yet. Anything else: closed.',
      body: 'An invitation waits for {#14} days. Viewers see only accepted channels.',
    },
    details: {
      label: 'Details',
      tip: 'Views, likes, comments and open reports, then the channel, owner, dates, size, category and language.',
      body: 'Large counts are shortened to thousands or millions. Dates are in your time zone. Dimensions and size are of the uploaded file. Open the channel or the owner from their links.',
    },
    edit: {
      label: 'Edit',
      tip: 'Change the title, description, visibility or thumbnail. Each change is kept in the admin history.',
      body: 'Edits apply at once and are recorded in the admin history with your name. The thumbnail must be a JPEG, PNG or WebP image; you can crop it before it is uploaded.',
    },
    publish: {
      label: 'Publishing',
      tip: 'Unpublish hides the video from everyone but its owner. Republish shows it again.',
      body: 'Unpublishing is a moderation step that leaves the video in place: its owner still sees it with a notice. Republish undoes it. Reprocess asks Bunny to encode the original upload again, for a video that is stuck or encoded badly.',
    },
    reprocess: {
      label: 'Reprocess in Bunny',
      tip: 'Asks Bunny to encode the original upload again.',
      body: 'Use it when a video is stuck in processing or plays badly. Bunny encodes the original file again; the video keeps its id, title and stats, and the Processing card follows the new encode.',
    },
    move: {
      label: 'Move to another channel',
      tip: 'Moves the video to the channel you pick. It runs as a background job.',
      body: 'Pick the target channel and press Move. The move is queued; follow it in Background jobs on this page. The move is kept in the admin history.',
    },
    delete: {
      label: 'Delete',
      tip: 'Hides the video at once. It can be restored from Recently deleted for {#30} days.',
      body: 'Type the video’s id to confirm, and add a reason if you like: it is shown in Recently deleted. After {#30} days the video is deleted permanently from Bunny, storage, search and notifications.',
    },
  },
};

export default videos;
