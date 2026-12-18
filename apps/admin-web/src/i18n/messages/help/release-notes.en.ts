const releaseNotes = {
  area: { title: 'Release notes', intro: 'See what changed in each deployed version.' },
  items: {
    filters: { label: 'Find a release', tip: 'Choose Site, Admin or Devices and search the release history.', body: 'On the Devices tab, choose a platform to see releases for that platform. Select a version to copy its address from the browser.' },
    release: { label: 'Release summary', tip: 'Read what changed, then open technical details for the deployment record.', body: 'Admins can edit the English and Arabic summary and highlights. Every edit is recorded in Audit.' },
    status: { label: 'Release status', tip: 'Shows whether this version is live, rolled back or superseded.', body: 'A rolled-back release was withdrawn after deployment. A superseded release has a newer live version.' },
    jobs: { label: 'Indexing jobs', tip: 'Open a job to read its attempts and failure reason.', body: 'Check now starts a scan. If a release job exhausts its retries, open Errors to retry it.' },
  },
};

export default releaseNotes;
