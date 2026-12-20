/** Card and sign help for Scholar sites, English (`sites.*` in lib/help/ids.ts); sites.ar.ts has the same keys. */
const sites = {
  area: {
    title: 'Scholar sites',
    intro: 'A scholar site is a white-label website for a channel, an add-on given here. The channel owner and admins build and run it in Studio → Site; this page gives sites, sets their limits, and makes them live, suspends or takes them away.',
  },
  items: {
    grant: {
      label: 'Give a channel a site',
      tip: 'Give a channel a site: its tier, subdomain, languages and limits. It starts in setup, so only the channel’s team sees it.',
      body: 'The subdomain is checked as you type: free, taken by another site, or reserved. The White-label + domain tier also lets the owner add their own domains, up to the limit set here.',
    },
    list: {
      label: 'Sites',
      tip: 'Every channel with a site: its main address, status, tier and who last changed it. Open a channel’s name to manage its site.',
      body: 'Search by channel name or @handle. Changing the subdomain later keeps the old address redirecting to the new one for {#12} months.',
    },
    status: {
      label: 'Site status',
      tip: 'Setup: being built, not public yet. Live: anyone can open it. Suspended: shows an unavailable page. Revoked: taken away.',
      body: 'Making a site live lets search engines index it. A revoked site’s addresses redirect to the channel; its settings are kept and you can restore it for {#30} days.',
    },
    'domain-status': {
      label: 'Domain status',
      tip: 'Waiting for DNS: the owner has not added the DNS records yet. Issuing certificate: almost ready. Live: the domain shows the site. Not verified: the check failed.',
      body: 'The records the owner adds are under each domain that is not live yet. Check now looks again at once instead of waiting.',
    },
    primary: {
      label: 'Main address',
      tip: 'The domain set as the site’s main address.',
      body: 'Removing the main domain makes the {brandChannelSites} address the main address again.',
    },
  },
};

export default sites;
