/**
 * Viewer blocks (wiki AUN-VIEWER-BLOCKS), en/ar: a viewer blocks a channel or a person for themselves.
 * Their videos, Shorts, posts, comments and live chat messages are hidden from that viewer only.
 *
 * Tone (wiki "Copy Tone Guide"): channels, videos, Shorts, posts; Arabic says «مرئي / مرئيات», never
 * «فيديو», with the Arabic comma «،» and no Latin letters or ASCII digits outside placeholders.
 */

export interface ViewerBlocksTranslations {
  /** Menu item beside Report on a video, a channel, a post or a comment posted as a channel */
  blockChannel: string;
  /** Menu item on a comment posted as a person (not as a channel) */
  blockPerson: string;
  /** Menu item on a live chat message, for viewers who don't moderate the chat */
  hideChatAuthor: string;
  unblock: string;
  /** Confirm dialog; {name} is the channel's or the person's name */
  confirmTitle: string;
  confirmChannelBody: string;
  /** Signed in: blocking also ends the viewer's subscriptions to the channel */
  confirmChannelBodySignedIn: string;
  confirmPersonBody: string;
  confirm: string;
  cancel: string;
  /** Toast after blocking */
  blockedChannel: string;
  blockedChannelUnsubscribed: string;
  blockedPerson: string;
  undo: string;
  /** Undo while it runs */
  undoing: string;
  /** Closes the toast */
  dismiss: string;
  /** Toast after unblocking; {name} */
  unblocked: string;
  failed: string;
  unblockFailed: string;
  /** Past the most an account keeps */
  limitReached: string;
  /** Signed out: {count} is the most a device keeps */
  guestLimitReached: string;
  /** The channel page of a blocked channel */
  channelPageTitle: string;
  channelPageBody: string;
  /** Settings card and page */
  settingsTitle: string;
  settingsDescription: string;
  settingsEmpty: string;
  settingsLoading: string;
  settingsLoadFailed: string;
  retry: string;
  /** Shown under the list when the viewer is signed out: the list is on this device only */
  signedOutNote: string;
  /** What an entry is */
  kindChannel: string;
  kindPerson: string;
  /** An entry whose channel or account is gone */
  unknownName: string;
  /** Accessible name of an Unblock button; {name} */
  unblockLabel: string;
  /** In place of a hidden comment's replies count etc.: nothing; in place of a list emptied by blocks */
  allHidden: string;
}

export const VIEWER_BLOCKS_EN: ViewerBlocksTranslations = {
  blockChannel: 'Block channel',
  blockPerson: 'Block this person',
  hideChatAuthor: 'Hide messages from this person',
  unblock: 'Unblock',
  confirmTitle: 'Block {name}?',
  confirmChannelBody: 'You won’t see this channel’s videos, Shorts, posts or comments anywhere on Al Ummah Now. The channel isn’t told. You can unblock it in Settings.',
  confirmChannelBodySignedIn: 'You won’t see this channel’s videos, Shorts, posts or comments anywhere on Al Ummah Now, and if you’re subscribed, you’ll be unsubscribed. The channel isn’t told. You can unblock it in Settings.',
  confirmPersonBody: 'You won’t see this person’s comments or live chat messages. They aren’t told. You can unblock them in Settings.',
  confirm: 'Block',
  cancel: 'Cancel',
  blockedChannel: 'Channel blocked',
  blockedChannelUnsubscribed: 'Channel blocked and unsubscribed',
  blockedPerson: 'Person blocked',
  undo: 'Undo',
  undoing: 'Undoing…',
  dismiss: 'Dismiss',
  unblocked: '{name} unblocked',
  failed: 'Couldn’t block. Try again.',
  unblockFailed: 'Couldn’t unblock. Try again.',
  limitReached: 'Your blocked list is full. Unblock someone to block more.',
  guestLimitReached: 'You can block up to {count} on this device. Sign in to block more.',
  channelPageTitle: 'You blocked this channel',
  channelPageBody: 'Its videos, Shorts and posts are hidden for you.',
  settingsTitle: 'Blocked channels',
  settingsDescription: 'Channels and people you blocked. What they publish or write is hidden for you only.',
  settingsEmpty: 'You haven’t blocked any channels.',
  settingsLoading: 'Loading your blocked channels…',
  settingsLoadFailed: 'Couldn’t load your blocked channels.',
  retry: 'Try again',
  signedOutNote: 'This list is saved on this device. Sign in to keep it on all your devices.',
  kindChannel: 'Channel',
  kindPerson: 'Person',
  unknownName: 'Unavailable',
  unblockLabel: 'Unblock {name}',
  allHidden: 'Everything here is from channels you blocked.',
};

export const VIEWER_BLOCKS_AR: ViewerBlocksTranslations = {
  blockChannel: 'حظر القناة',
  blockPerson: 'حظر هذا الشخص',
  hideChatAuthor: 'إخفاء رسائل هذا الشخص',
  unblock: 'إلغاء الحظر',
  confirmTitle: 'هل تريد حظر {name}؟',
  confirmChannelBody: 'لن ترى مرئيات هذه القناة ولا مقاطعها القصيرة ولا منشوراتها ولا تعليقاتها في أي مكان على الأمة الآن، ولن تُبلَّغ القناة بذلك. يمكنك إلغاء الحظر من الإعدادات.',
  confirmChannelBodySignedIn: 'لن ترى مرئيات هذه القناة ولا مقاطعها القصيرة ولا منشوراتها ولا تعليقاتها في أي مكان على الأمة الآن، وإن كنت مشتركًا فيها فسيُلغى اشتراكك. لن تُبلَّغ القناة بذلك، ويمكنك إلغاء الحظر من الإعدادات.',
  confirmPersonBody: 'لن ترى تعليقات هذا الشخص ولا رسائله في الدردشة المباشرة، ولن يُبلَّغ بذلك. يمكنك إلغاء الحظر من الإعدادات.',
  confirm: 'حظر',
  cancel: 'إلغاء',
  blockedChannel: 'حُظرت القناة',
  blockedChannelUnsubscribed: 'حُظرت القناة وأُلغي اشتراكك فيها',
  blockedPerson: 'حُظر هذا الشخص',
  undo: 'تراجع',
  undoing: 'جارٍ التراجع…',
  dismiss: 'إغلاق',
  unblocked: 'أُلغي حظر {name}',
  failed: 'تعذّر الحظر، حاول مرة أخرى.',
  unblockFailed: 'تعذّر إلغاء الحظر، حاول مرة أخرى.',
  limitReached: 'قائمة المحظورين ممتلئة، ألغِ حظر أحدهم لتتمكن من حظر غيره.',
  guestLimitReached: 'يمكنك أن تحظر {count} على الأكثر على هذا الجهاز، سجّل الدخول لتحظر أكثر.',
  channelPageTitle: 'لقد حظرت هذه القناة',
  channelPageBody: 'مرئياتها ومقاطعها القصيرة ومنشوراتها مخفية عنك.',
  settingsTitle: 'القنوات المحظورة',
  settingsDescription: 'القنوات والأشخاص الذين حظرتهم، وما ينشرونه أو يكتبونه مخفي عنك وحدك.',
  settingsEmpty: 'لم تحظر أي قناة بعد.',
  settingsLoading: 'جارٍ تحميل القنوات المحظورة…',
  settingsLoadFailed: 'تعذّر تحميل القنوات المحظورة.',
  retry: 'حاول مرة أخرى',
  signedOutNote: 'هذه القائمة محفوظة على هذا الجهاز، سجّل الدخول لتبقى على جميع أجهزتك.',
  kindChannel: 'قناة',
  kindPerson: 'شخص',
  unknownName: 'غير متاح',
  unblockLabel: 'إلغاء حظر {name}',
  allHidden: 'كل ما هنا من قنوات حظرتها.',
};

export function viewerBlocksTranslations(lang: string | null | undefined): ViewerBlocksTranslations {
  return lang === 'ar' ? VIEWER_BLOCKS_AR : VIEWER_BLOCKS_EN;
}
