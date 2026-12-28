/** Collaborations on a video (AUN-958): every notice, in the reader's language, with names and titles kept in their own order. */
import { getTranslations } from '@/lib/i18n/utils/getTranslations';
import { isCenterKey } from '@/lib/notifications/render';
import { resolveNotificationText } from '../notification-text';

const n = (name: string) => `\u2068${name}\u2069`;
const params = { ownerChannel: 'Corner', ownerChannel_ar: 'الركن', channel: 'Noor', channel_ar: 'نور', videoTitle: 'Patience', videoTitle_ar: 'الصبر', reason: 'Asked by email' };
const [EO, EC, ET, AO, AC, AT] = [n('Corner'), n('Noor'), n('Patience'), n('الركن'), n('نور'), n('الصبر')];

const SAID: Record<string, [string, string]> = {
  collaborationInvited: [`${EO} invited ${EC} to collaborate on “${ET}”. Open it to accept or decline.`, `دعت القناة ${AO} قناتك ${AC} إلى التعاون على المرئي "${AT}". يمكنك قبول الدعوة أو رفضها.`],
  collaborationAccepted: [`${EC} is now a collaborator on “${ET}”.`, `أصبحت القناة ${AC} متعاونة على المرئي "${AT}".`],
  collaborationDeclined: [`${EC} declined to collaborate on “${ET}”.`, `رفضت القناة ${AC} التعاون على المرئي "${AT}".`],
  collaborationWithdrawn: [`${EC} is no longer a collaborator on “${ET}”.`, `لم تعد القناة ${AC} متعاونة على المرئي "${AT}".`],
  collaborationRemoved: [`${EO} removed ${EC} from the collaborators on “${ET}”.`, `أزالت القناة ${AO} قناتك ${AC} من المتعاونين على المرئي "${AT}".`],
  collaborationRemovedByTeam: [`The Al Ummah Now team removed ${EC} from the collaborators on “${ET}”. Reason: ${n('Asked by email')}`, `أزال فريق الأمة الآن القناة ${AC} من المتعاونين على المرئي "${AT}". السبب: ${n('Asked by email')}`],
  collaborationCancelledByTeam: [`The Al Ummah Now team cancelled the invitation for ${EC} to collaborate on “${ET}”.`, `ألغى فريق الأمة الآن دعوة القناة ${AC} إلى التعاون على المرئي "${AT}".`],
  collaborationFileReplaced: [`${EO} replaced the video file of “${ET}”, which ${EC} collaborates on. You can leave the collaboration.`, `استبدلت القناة ${AO} ملف المرئي "${AT}" الذي تتعاون عليه قناتك ${AC}. يمكنك الانسحاب من التعاون.`],
  collaborationAudienceChanged: [`${EO} changed whether “${ET}” is made for kids. ${EC} collaborates on it and can leave.`, `غيّرت القناة ${AO} تصنيف المرئي "${AT}" من حيث كونه مخصصًا للأطفال. تتعاون عليه قناتك ${AC} ويمكنك الانسحاب.`],
  collaborationTakenDown: [`“${ET}”, which ${EC} collaborates on, was taken down. This does not count against your channel.`, `أُزيل المرئي "${AT}" الذي تتعاون عليه قناتك ${AC}. لا يُحتسب ذلك مخالفة على قناتك.`],
};

it.each(Object.entries(SAID))('%s', (key, [en, ar]) => {
  const event = { type: 'notification', notificationId: 'n', userId: 'u', notificationType: 'system', notificationKey: key, params } as never;
  expect(isCenterKey(key)).toBe(true);
  const said = [resolveNotificationText(event, getTranslations('en'), 'en'), resolveNotificationText(event, getTranslations('ar'), 'ar')];
  expect(said.map((s) => s.message)).toEqual([en, ar]);
  for (const { title } of said) expect(title).not.toMatch(/[{}]|^$/);
});
