'use client';

import { ListForm } from '@/components/list/ListForm';
import Link from '@/components/AppLink';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { fieldClass, linkClass } from '@/components/ui';
import { Autocomplete } from '@/components/search/Autocomplete';
import { CONTACT_STATUSES, CONTACT_TOPICS, SEND_FAILED, type ContactInboxFilters } from './filters';
import { DateField } from '@/components/DateField';
import { Select, type SelectChangeEvent } from '@/components/select/Select';

/** GET form: filters live in the URL. Selects submit on change; text and dates on Apply. */
export function ContactFilterBar({ filters, active }: { filters: ContactInboxFilters; active: boolean }) {
  const { t } = useLanguage();
  const submitOnChange = (e: SelectChangeEvent) => e.currentTarget.form?.requestSubmit();

  return (
    <ListForm action="/contact" role="search" aria-label={t('contact.filtersLabel')} className="flex flex-wrap items-end gap-3" data-testid="contact-filters" values={filters}>
      {/* The Unread view keeps its filter when the form is applied */}
      {filters.read && <input type="hidden" name="read" value={filters.read} />}
      <Autocomplete
        kind="contact"
        mode="search"
        name="q"
        label={t('contact.search')}
        defaultValue={filters.q ?? ''}
        placeholder={t('contact.searchPlaceholder')}
        className="grow sm:grow-0 sm:w-64"
        testId="contact-search"
      />
      <div className="flex flex-col gap-1">
        <label htmlFor="contact-status" className="text-sm text-fg-muted">
          {t('contact.statusFilter')}
        </label>
        <Select id="contact-status" name="status" defaultValue={filters.status ?? ''} onChange={submitOnChange} className={fieldClass} data-testid="contact-status-filter">
          <option value="">{t('contact.allStatuses')}</option>
          {CONTACT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {translateDynamic(t, 'contactStatus', s)}
            </option>
          ))}
          <option value={SEND_FAILED}>{t('contact.sendFailed')}</option>
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="contact-topic" className="text-sm text-fg-muted">
          {t('contact.topicFilter')}
        </label>
        <Select id="contact-topic" name="topic" defaultValue={filters.topic ?? ''} onChange={submitOnChange} className={fieldClass}>
          <option value="">{t('contact.allTopics')}</option>
          {CONTACT_TOPICS.map((s) => (
            <option key={s} value={s}>
              {translateDynamic(t, 'contactTopic', s)}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="contact-assignee" className="text-sm text-fg-muted">
          {t('contact.assigneeFilter')}
        </label>
        <Select id="contact-assignee" name="assignee" defaultValue={filters.assignee ?? ''} onChange={submitOnChange} className={fieldClass}>
          <option value="">{t('contact.assigneeAny')}</option>
          <option value="me">{t('contact.assigneeMe')}</option>
          <option value="unassigned">{t('contact.assigneeNone')}</option>
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="contact-from" className="text-sm text-fg-muted">
          {t('contact.fromFilter')}
        </label>
        <DateField id="contact-from" name="from" defaultValue={filters.from ?? ''} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="contact-to" className="text-sm text-fg-muted">
          {t('contact.toFilter')}
        </label>
        <DateField id="contact-to" name="to" defaultValue={filters.to ?? ''} />
      </div>
      <button
        type="submit"
        className="bg-accent hover:bg-accent-hover text-on-accent rounded px-4 py-2 font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-focus"
        data-testid="contact-apply"
      >
        {t('contact.apply')}
      </button>
      {active && (
        <Link href="/contact" className={`${linkClass} py-2`}>
          {t('contact.clear')}
        </Link>
      )}
    </ListForm>
  );
}
