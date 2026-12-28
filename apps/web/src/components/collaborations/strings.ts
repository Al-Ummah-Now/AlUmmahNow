/**
 * Every text of channel collaborations on a video (AUN-958), English and Arabic side by side.
 * Notification texts live in shared-types (i18n-static), next to the other notices.
 * {name} parts are filled with fillTemplate; names are isolated by the component that shows them.
 */
export const collaborationStrings = {
  en: {
    // Credit (cards, watch page, player, comments)
    and: 'and ',
    openChannels: 'Show the channels in this video',
    sheetTitle: 'Channels in this video',
    creator: 'Creator',
    collaborator: 'Collaborator',
    subscribeMenu: 'Subscribe',
    subscribedMenu: 'Subscribed',
    subscribeTo: 'Subscribe to {channel}',
    subscribedTo: 'Subscribed to {channel}',
    yourChannel: 'Your channel',
  },
  ar: {
    and: 'و',
    openChannels: 'عرض القنوات المشاركة في هذا المرئي',
    sheetTitle: 'القنوات المشاركة في هذا المرئي',
    creator: 'صاحب المرئي',
    collaborator: 'متعاون',
    subscribeMenu: 'اشترك',
    subscribedMenu: 'مشترك',
    subscribeTo: 'اشترك في {channel}',
    subscribedTo: 'أنت مشترك في {channel}',
    yourChannel: 'قناتك',
  },
} as const;

type Texts<T> = { [K in keyof T]: T[K] extends string ? string : Texts<T[K]> };
export type CollaborationTexts = Texts<(typeof collaborationStrings)['en']>;

export const collaborationTexts = (lang: string): CollaborationTexts => collaborationStrings[lang === 'ar' ? 'ar' : 'en'];
