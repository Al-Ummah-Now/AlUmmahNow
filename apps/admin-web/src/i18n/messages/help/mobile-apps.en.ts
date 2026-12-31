/** Card and sign help for Mobile apps, English (`mobile-apps.*` in lib/help/ids.ts); mobile-apps.ar.ts has the same keys. */
const mobileApps = {
  area: {
    title: 'Mobile apps',
    intro: 'What the store releases of the native apps need from this site: universal links and App Links, passkeys in the apps, and app attestation. Empty values publish nothing. The store links on the Apps pages are not set here: they come from the list of published apps in the platform’s code, and show on production only.',
  },
  items: {
    apple: {
      label: 'Apple (iPhone, iPad, Mac)',
      tip: 'The Apple Team ID and the apps’ bundle ids, the App Clip, and App Attest. They build the apple-app-site-association file.',
      body: 'Until the Team ID is set, the site serves no apple-app-site-association file, so links open in the browser, not the app.',
    },
    android: {
      label: 'Android',
      tip: 'Each Android package with its signing certificate fingerprints, and Play Integrity. They build the assetlinks.json file.',
      body: 'A package without a fingerprint is left out of assetlinks.json. The fingerprints come from Play Console, under App integrity.',
    },
    'play-integrity-key': {
      label: 'Google service account key',
      tip: 'The JSON key the videos API signs in to Google with to check Play Integrity tokens. Only super admins set, test or remove it.',
      body: 'The key is encrypted when it is saved and is never shown again: the card shows only the service account’s email, who set it and when, and the last test. Test key asks Google for a sign-in token with the Play Integrity scope; it reads and changes nothing. Play Integrity cannot be turned on without a key, and the key cannot be removed while Play Integrity relies on it. Setting or removing it asks you to confirm it is you.',
    },
    'play-integrity-key-status': {
      label: 'Key status',
      tip: 'Green: a key is in use. Grey: no key. Red: Google refused the key, or it can no longer be read; set it again.',
      body: 'The status names the service account the key belongs to. “Not set here” means the key set up with this deployment is in use until one is saved on this page.',
    },
    served: {
      label: 'Served or not',
      tip: 'Served: the site publishes this file now. Not served: there is nothing to list in it yet.',
      body: 'A file is served once the values it needs are saved. Changes reach the site within a few minutes.',
    },
    enforce: {
      label: 'Require a proof',
      tip: 'App sign-ins listed here must prove they are the genuine app with every comment, post and report.',
      body: 'Leave it empty to accept proofs without requiring them. The line under it says whether App Attest and Play Integrity are on.',
    },
    files: {
      label: 'What the videos site serves',
      tip: 'The two files the videos site publishes from the Apple and Android values, as they are now.',
      body: 'The apps’ links open in the app only once these files list it. Each file name opens the live file.',
    },
    'short-links': {
      label: 'Short-link domain',
      tip: 'The same two files on the short-link domain, for shared short links and App Clips or Instant Apps.',
      body: 'Passkeys stay on the main site only, so these files list links but not passkeys.',
    },
    history: {
      label: 'Recent changes',
      tip: 'The latest saves of these settings: what changed, when and by whom.',
      body: 'Each line says what changed, when and who changed it. The audit log has the full history.',
    },
  },
};

export default mobileApps;
