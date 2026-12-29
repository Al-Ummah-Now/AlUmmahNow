/** Card and sign help for the Imports pages, English (`imports.*` in lib/help/ids.ts); imports.ar.ts has the same keys. */
const imports = {
  area: {
    title: 'Imports',
    intro: 'Files the team sends with {brand} Tools, the staff import app: each batch, its files and what became of each one.',
  },
  items: {
    'item-state': {
      label: 'File state',
      tip: 'Uploaded: the file arrived. Uploading: it is on its way. Failed: the app stopped on it.',
      body: 'On the list, each tag counts the batch’s files in that state. On a batch, each file has its own tag. A failed file shows the app’s error under Technical details.',
    },
    'video-status': {
      label: 'Video status',
      tip: 'What became of the video made from this file: waiting, processing, encoding, ready, failed or archived.',
      body: 'Once a file is uploaded it becomes a video and is processed like any upload. Open the video for the details of its processing.',
    },
    part: {
      label: 'Sidecar part',
      tip: 'A part that came with the file, such as captions, a playlist or a thumbnail, and whether it was added to the video.',
      body: 'On the video: the part was added. Waiting: the attach job has not added it yet. Not added: the attach job stopped; a note says why, and Open in Jobs shows the job.',
    },
    'caption-state': {
      label: 'Captions state',
      tip: 'Where this language’s captions are: working, draft, published or failed.',
      body: 'Captions come with the file, from speech to text, or from a translation. Working: the job runs. Draft: they wait for someone to publish them. Published: viewers see them. Failed: the reason is shown under it.',
    },
    'channel-filter': {
      label: 'Channel filter',
      tip: 'Only batches imported into this channel are shown.',
      body: 'When the list is filtered to a channel, it keeps to that channel’s batches. Choose All imports to see every batch again.',
    },
    'original-dates': {
      label: 'Original dates',
      tip: 'The dates imported videos were first published, and which videos can still get them.',
      body: 'A check compares each imported video with the date that came with its file, or its date on YouTube, and changes nothing. Change the dates to give those videos their original publish date, which orders them in the channel. Undo puts the earlier dates back. Videos without a known date are listed so you can import their folder again.',
    },
  },
};

export default imports;
