/**
 * The admin guide's fixed words (adminHelp.* in i18n/messages), for the server pages and the client
 * help panel alike: whichever translator the caller has.
 */
import type { AdminHelpKind } from '@al-ummah/shared-types';
import type { Translator } from '@/i18n/translate';
import type { HelpContentLabels } from './HelpContent';

export function helpContentLabels(t: Translator): HelpContentLabels {
  return {
    opensInNewTab: t('adminHelp.opensInNewTab'),
    tipOnPage: {
      card: t('adminHelp.tipOnPage.card'),
      setting: t('adminHelp.tipOnPage.setting'),
      badge: t('adminHelp.tipOnPage.badge'),
      chart: t('adminHelp.tipOnPage.chart'),
      progress: t('adminHelp.tipOnPage.progress'),
      field: t('adminHelp.tipOnPage.field'),
    },
    callouts: {
      note: t('adminHelp.callouts.note'),
      tip: t('adminHelp.callouts.tip'),
      important: t('adminHelp.callouts.important'),
      warning: t('adminHelp.callouts.warning'),
      caution: t('adminHelp.callouts.caution'),
    },
    reference: (n) => t('adminHelp.reference', { n }),
    pictureAlt: t('adminHelp.pictureAlt'),
  };
}

export function helpKindLabels(t: Translator): Record<AdminHelpKind, string> {
  return {
    page: t('adminHelp.kinds.page'),
    task: t('adminHelp.kinds.task'),
    runbook: t('adminHelp.kinds.runbook'),
    glossary: t('adminHelp.kinds.glossary'),
    guide: t('adminHelp.kinds.guide'),
    'whats-new': t('adminHelp.kinds.whats-new'),
  };
}

/** The headings of an area's articles grouped by kind (plural: Pages, Runbooks…). */
export function helpKindGroupLabels(t: Translator): Record<AdminHelpKind, string> {
  return {
    page: t('adminHelp.kindGroups.page'),
    task: t('adminHelp.kindGroups.task'),
    runbook: t('adminHelp.kindGroups.runbook'),
    glossary: t('adminHelp.kindGroups.glossary'),
    guide: t('adminHelp.kindGroups.guide'),
    'whats-new': t('adminHelp.kindGroups.whats-new'),
  };
}
