/**
 * What an upload's row says and offers in every state (AUN-959, the approved design): one place for the
 * batch queue, the single upload and the uploads a closed page left.
 */
import { fillTemplate, formatPercent, type AppTranslations, type UploadQueueItem } from '@al-ummah/shared-types';
import { finishByText } from './finish-by';
import { formatWait } from './friendly-error';
import type { ProcessingPhase } from './processing-status';
import { timeLeftText } from './time-left';

export type RowIcon = 'offline' | 'turn' | 'paused' | 'person' | 'clock' | 'folder' | 'bin' | 'info' | 'check' | 'alert' | 'cancelled';
/** calm: the page's text colour; attention: gold, the person can do something; stopped: red; done: green */
export type RowTone = 'calm' | 'attention' | 'stopped' | 'done';
export type RowAction = 'pause' | 'resume' | 'cancel' | 'remove' | 'signIn' | 'choose' | 'again' | 'terms';

export interface RowView {
  /** The state's name, for tests and styles */
  state: string;
  icon: RowIcon | null;
  tone: RowTone;
  text: string;
  more?: string;
  /** moving: gold, bytes are on their way; saved: grey, the server keeps this share; null: no bar */
  bar: 'moving' | 'saved' | null;
  percent: number;
  actions: RowAction[];
  /** Read aloud when it changes (never a percentage, which changes all the time) */
  announce: string;
}

export type RowInput = Pick<UploadQueueItem, 'status' | 'progress'>
  & Partial<Pick<UploadQueueItem, 'phase' | 'timeLeft' | 'goingOnFrom' | 'finishBy' | 'stop' | 'alreadyUploaded'>>
  & { slow?: boolean; error?: string; processingPhase?: ProcessingPhase; pageClosed?: boolean; otherFile?: boolean };

type Texts = Pick<AppTranslations, 'uploadStatus' | 'batch'>;

export function rowView(t: Texts, lang: string, row: RowInput, now = new Date()): RowView {
  const texts = t.uploadStatus.line;
  // Rounded down: 100% is said only once everything is there
  const percent = Math.max(0, Math.min(100, Math.floor(row.progress)));
  const withPercent = (template: string, value = percent) => fillTemplate(lang, template, { percent: formatPercent(lang, value / 100) });
  const saved = percent > 0 ? withPercent(texts.saved) : undefined;
  const view = (state: string, v: Omit<RowView, 'state' | 'percent' | 'announce'> & { announce?: string }): RowView => ({ state, percent, announce: v.text, ...v });
  const finishBy = finishByText(lang, row.finishBy, now);

  if (row.pageClosed) {
    if (row.stop?.reason === 'deleted') return view('deleted', { icon: 'bin', tone: 'stopped', text: texts.deleted, bar: null, actions: ['remove'] });
    return view('pageClosed', {
      icon: 'folder', tone: 'attention', text: withPercent(texts.pageClosed),
      more: row.otherFile ? texts.otherFile : finishBy ? fillTemplate(lang, texts.finishBy, { date: finishBy }) : texts.pageClosedDo,
      bar: 'saved', actions: ['choose', 'remove'],
      ...(row.otherFile ? { announce: texts.otherFile } : {}),
    });
  }

  switch (row.status) {
    case 'pending':
    case 'initiating':
    case 'uploading': {
      const on: RowAction[] = row.status === 'uploading' ? ['pause', 'cancel'] : ['remove'];
      const bar = percent > 0 ? ('saved' as const) : null;
      if (row.phase === 'signin') return view('signIn', { icon: 'person', tone: 'attention', text: texts.signIn, more: saved, bar, actions: ['signIn', 'remove'] });
      if (row.phase === 'waiting') return view('offline', { icon: 'offline', tone: 'calm', text: texts.offline, more: saved, bar, actions: on });
      if (row.status !== 'uploading') return view('pending', { icon: 'clock', tone: 'calm', text: t.batch.pending, bar: null, actions: on });
      if (row.phase === 'turn') return view('turn', { icon: 'turn', tone: 'calm', text: texts.turn, more: saved ?? (row.slow ? texts.turnSlow : undefined), bar, actions: on });
      const left = row.timeLeft ? timeLeftText(t, lang, row.timeLeft) : null;
      const text = row.goingOnFrom !== undefined
        ? withPercent(texts.goingOn, row.goingOnFrom)
        : left ? fillTemplate(lang, texts.up, { percent: formatPercent(lang, percent / 100), left }) : withPercent(texts.upOnly);
      return view(row.slow ? 'slow' : 'uploading', { icon: null, tone: 'calm', text, more: row.slow ? texts.slow : undefined, bar: 'moving', actions: on, announce: row.slow ? texts.slow : t.batch.uploading });
    }
    case 'paused': {
      const paused = withPercent(texts.paused);
      if (finishBy) return view('finishBy', { icon: 'clock', tone: 'attention', text: fillTemplate(lang, texts.finishBy, { date: finishBy }), more: paused, bar: 'saved', actions: ['resume', 'remove'] });
      return view('paused', { icon: 'paused', tone: 'calm', text: paused, bar: 'saved', actions: ['resume', 'remove'] });
    }
    case 'processing':
    case 'completed':
      if (row.alreadyUploaded) return view('alreadyUploaded', { icon: 'check', tone: 'done', text: t.batch.alreadyUploaded, bar: null, actions: ['remove'] });
      if (row.processingPhase === 'ready') return view('ready', { icon: 'check', tone: 'done', text: t.uploadStatus.row.ready, bar: null, actions: ['remove'] });
      if (row.processingPhase === 'failed') return view('processingFailed', { icon: 'alert', tone: 'stopped', text: t.uploadStatus.row.failed, bar: null, actions: ['remove'] });
      return view('done', { icon: 'check', tone: 'done', text: texts.done, bar: null, actions: row.status === 'completed' ? ['remove'] : [] });
    case 'cancelled':
      return view('cancelled', { icon: 'cancelled', tone: 'calm', text: t.batch.cancelled, bar: null, actions: ['remove'] });
    case 'failed':
      return stopped();
  }

  function stopped(): RowView {
    switch (row.stop?.reason) {
      case 'plan': {
        const seconds = row.stop.retryAt ? (row.stop.retryAt - now.getTime()) / 1000 : 0;
        return view('plan', {
          icon: 'clock', tone: 'stopped', text: texts.plan,
          more: seconds > 0 ? fillTemplate(lang, texts.planDo, { time: formatWait(t, seconds, lang) }) : undefined,
          bar: null, actions: ['again', 'remove'],
        });
      }
      case 'large':
        return view('large', { icon: 'alert', tone: 'stopped', text: texts.large, more: texts.largeDo, bar: null, actions: ['choose', 'remove'] });
      case 'long':
        return view('long', { icon: 'alert', tone: 'stopped', text: texts.long, more: texts.longDo, bar: null, actions: ['choose', 'remove'] });
      case 'deleted':
        return view('deleted', { icon: 'bin', tone: 'stopped', text: texts.deleted, bar: null, actions: ['remove'] });
      case 'account':
        return view('account', { icon: 'person', tone: 'stopped', text: texts.account, bar: null, actions: ['remove'] });
      case 'terms':
        return view('terms', { icon: 'info', tone: 'attention', text: texts.termsNeed, bar: null, actions: ['terms', 'remove'] });
      case 'gone':
        return view('gone', { icon: 'folder', tone: 'attention', text: texts.gone, more: texts.goneDo, bar: percent > 0 ? 'saved' : null, actions: ['choose', 'remove'] });
      default:
        return view('failed', { icon: 'alert', tone: 'stopped', text: row.error ?? t.batch.errors.uploadFailedRetry, more: saved, bar: percent > 0 ? 'saved' : null, actions: ['again', 'remove'] });
    }
  }
}
