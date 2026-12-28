/**
 * The new-video notice of a video with collaborators (AUN-958, R15, R27): the subscribers of the owner's
 * channel first, then those of each credited one, a chain of messages. Never side by side: a page also
 * pushes the rows an earlier attempt left, so two channels at once could push the same row twice.
 */
import { blockersOfQuery, creditedWhenPublishedQuery, featureGate, joinedChannelNames, type NotificationFanoutPayload, type NotificationParams, type SearchChannelPayload, type SearchDb } from '@al-ummah/shared-types';

interface Env {
  SEARCH_DB?: unknown;
}

const isOn = async (env: Env): Promise<boolean> => (await featureGate(env as never, 'collaborations')).on;

/** The owner's name params with the credited channels' names joined on, in both languages. */
function withNames(params: NotificationParams | undefined, credited: SearchChannelPayload[]): NotificationParams {
  const own = (lang?: string) => String((lang && params?.[`channelName_${lang}`]) || params?.channelName || '');
  const joined = (lang: string, names: string[]) => joinedChannelNames(names, lang);
  const inLang = (lang: string) => joined(lang, [own(lang), ...credited.map((c) => c.nameLocalized?.[lang] || c.name)]);
  return {
    ...params,
    channelName: joined(/\p{Script=Arabic}/u.test(own()) ? 'ar' : 'en', [own(), ...credited.map((c) => c.name)]),
    channelName_en: inLang('en'),
    channelName_ar: inLang('ar'),
  };
}

/**
 * The first message of a new video, with the channels it named when it came out; the rest of the chain
 * carries them along. Any other message as it is. Throws when they can't be read: the message is tried again.
 */
export async function withCredited(env: Env, payload: NotificationFanoutPayload, sentAt: number | string): Promise<NotificationFanoutPayload> {
  if (payload.kind !== 'new_video' || payload.afterUserId || payload.credited || !env.SEARCH_DB || !(await isOn(env))) return payload;
  const at = new Date(sentAt).getTime();
  const query = creditedWhenPublishedQuery(payload.entityId, Number.isFinite(at) ? at : Date.now());
  const { results } = await (env.SEARCH_DB as SearchDb).prepare(query.sql).bind(...query.params).all<{ channel_id: string; payload: string }>();
  if (!results?.length) return payload;
  return {
    ...payload,
    params: withNames(payload.params, results.map((row) => JSON.parse(row.payload) as SearchChannelPayload)),
    credited: { channels: results.map((row) => row.channel_id), turn: 0 },
  };
}

/** The subscribers of a credited channel hear nothing once the feature is off. */
export const stopsHere = async (env: Env, payload: NotificationFanoutPayload): Promise<boolean> => !!payload.credited?.turn && !(await isOn(env));

/** Who blocked a channel the video names: they get no notice of it, whichever of its channels they follow. */
export function blockersOf(env: Env, payload: NotificationFanoutPayload): ((after: string, last: string) => Promise<string[]>) | undefined {
  if (!payload.credited) return undefined;
  const channels = [payload.channelId, ...payload.credited.channels];
  return async (after, last) => {
    const query = blockersOfQuery(channels, after, last);
    const { results } = await (env.SEARCH_DB as SearchDb).prepare(query.sql).bind(...query.params).all<{ user_id: string }>();
    return (results ?? []).map((row) => row.user_id);
  };
}

/** The first page of the next channel, when there is one. */
export function nextChannel(payload: NotificationFanoutPayload): NotificationFanoutPayload | null {
  if (!payload.credited || payload.credited.turn >= payload.credited.channels.length) return null;
  const next: NotificationFanoutPayload = { ...payload, credited: { ...payload.credited, turn: payload.credited.turn + 1 } };
  delete next.afterUserId;
  return next;
}
