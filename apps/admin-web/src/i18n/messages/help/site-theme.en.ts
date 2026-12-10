/** Card and sign help for Site theme and the theme builder, English (`site-theme.*` in lib/help/ids.ts); site-theme.ar.ts has the same keys. */
const siteTheme = {
  area: {
    title: 'Site theme',
    intro: 'One theme for the whole videos site, and the builder for making your own. Changes reach visitors within about a minute.',
  },
  items: {
    theme: {
      label: 'Theme',
      tip: 'One theme you can use for the site. The current one is marked.',
      body: 'Use this theme switches the site to it for everyone.',
    },
    history: {
      label: 'Recent changes',
      tip: 'Which theme the site used and when it changed, with who changed it.',
      body: 'The newest change is first. Default means no theme had been chosen before, so the site used its default.',
    },
    library: {
      label: 'Theme builder',
      tip: 'Every theme: built-in and your own, with its draft and published versions.',
      body: 'Each theme is a package: theme.json with its images and fonts. Duplicate a theme to start, edit it, preview it, then publish and use it. Export and import a theme as a .zip. A deleted theme can be restored from Recently deleted for a while; the site theme cannot be deleted.',
    },
    duplicate: {
      label: 'Duplicate',
      tip: 'A new theme copied from this one, with its own names and description in both languages.',
      body: 'The copy starts as a draft. Edit and publish it before using it for the site.',
    },
    builder: {
      label: 'Theme editor',
      tip: 'The theme’s colours, components, materials, type, images and files, in light and dark.',
      body: 'Save draft keeps your work without changing the site. Publish makes a new version, which can then be used as the site theme.',
    },
  },
};

export default siteTheme;
