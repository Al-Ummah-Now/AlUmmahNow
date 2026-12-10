/** Card and sign help for Tiers and a user's tier, English (`tiers.*` in lib/help/ids.ts); tiers.ar.ts has the same keys. */
const tiers = {
  area: {
    title: 'Tiers',
    intro: 'What each account may do: uploads, channels and caption minutes come from its tier. Every account has one stored on it.',
  },
  items: {
    default: {
      label: 'Default tier',
      tip: 'The tier new sign-ups and invites start on.',
      body: 'Changing it only affects people who sign up afterwards; existing users keep their tier. A hidden tier cannot be the default.',
    },
    rank: {
      label: 'Rank',
      tip: 'The order of the tiers, lowest first. The Upgrade page and every tier picker use it.',
      body: 'An upgrade is a tier ranked above the user’s current one. Drag a tier, or use Move up and Move down.',
    },
    editor: {
      label: 'Tier',
      tip: 'One tier: its names and descriptions in English and Arabic, and what it allows.',
      body: 'A tier needs its name and description in both languages; until then it shows the Arabic missing tag.',
    },
    audit: {
      label: 'Recent changes',
      tip: 'Changes to the tiers, with who made them and when.',
      body: 'Every change on this page is recorded here, newest first.',
    },
    hidden: {
      label: 'Hidden',
      tip: 'This tier is not offered on the Upgrade page. Only people already on it see it.',
      body: 'People on a hidden tier keep it. The default tier is always shown, because every new account gets it.',
    },
    'arabic-missing': {
      label: 'Arabic missing',
      tip: 'Add its Arabic name and Arabic description: a tier needs both languages.',
      body: 'Open the tier, fill in both Arabic fields and save.',
    },
    users: {
      label: 'People on this tier',
      tip: 'How many accounts are on this tier now.',
      body: 'An Unlimited tier has its own colour, so it stands apart from the tiers with limits.',
    },
    'default-chip': {
      label: 'Default',
      tip: 'New sign-ups and invites start on this tier.',
      body: 'Change it in Default tier, at the top of the Tiers page.',
    },
    'user-tier': {
      label: 'Tier',
      tip: 'This person’s tier and where it came from: an invite, the default, an admin, a subscription, or being a super admin.',
      body: 'Managers and editors of their channels upload under the channel owner’s tier. Super admins always have Unlimited while they hold the role.',
    },
    'tier-chip': {
      label: 'Tier',
      tip: 'The tier this person is on now.',
      body: 'An Unlimited tier has its own colour. With no tier, the tag is grey, or in the warning colour when they need one.',
    },
    'needs-tier': {
      label: 'Needs tier',
      tip: 'They own a channel or have uploaded, but have no tier.',
      body: 'Their videos and channels stay visible, but they cannot upload or create channels until you assign one.',
    },
    'caption-minutes': {
      label: 'Caption minutes',
      tip: 'Minutes for automatic subtitles and translations: their tier’s monthly allowance, grants, and what is used.',
      body: 'Each video-minute costs a caption minute per language. Grants add minutes for this month only, or until used. The balance history lists every job and grant.',
    },
    'caption-warning': {
      label: 'Most of the month used',
      tip: 'They have used this share of the month’s caption minutes or more.',
      body: 'Past the monthly allowance, grants are used. If they go over, next month’s allowance or a grant pays that first.',
    },
    grant: {
      label: 'Grant',
      tip: 'Minutes an admin granted, with the reason, who granted them, and what is left.',
      body: 'Revoking a grant stops its unused minutes from counting from now. Minutes already used stay used.',
    },
  },
};

export default tiers;
