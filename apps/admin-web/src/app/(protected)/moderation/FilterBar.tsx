'use client';

import { ListForm } from '@/components/list/ListForm';
import Link from '@/components/AppLink';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { fieldClass, linkClass } from '@/components/ui';
import { Autocomplete } from '@/components/search/Autocomplete';
import { ENTITY_TYPES, REPORT_REASONS, REPORT_STATUSES, entitySuggestKind } from './filters';
import { Select, type SelectChangeEvent } from '@/components/select/Select';

interface FilterBarProps {
  status?: string;
  entityType?: string;
  reason?: string;
  entityId?: string;
  reporterId?: string;
}

/**
 * GET form so filters live in the URL (shareable, back-button friendly).
 * Selects submit on change; the Apply button covers keyboard users who
 * prefer to set multiple filters first.
 */
export function FilterBar({ status, entityType, reason, entityId, reporterId }: FilterBarProps) {
  const { t } = useLanguage();

  const submitOnChange = (e: SelectChangeEvent) => {
    const form = e.currentTarget.form;
    // A reported item belongs to one type: a new type drops it
    if (e.currentTarget.name === 'entity_type') {
      const entity = form?.elements.namedItem('entity_id');
      if (entity instanceof HTMLInputElement) entity.value = '';
    }
    form?.requestSubmit();
  };

  return (
    <ListForm
      action="/moderation"
      role="search"
      aria-label={t('moderation.filtersLabel')}
      className="flex flex-wrap items-end gap-3"
      data-testid="moderation-filters"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor="filter-reason" className="text-sm text-fg-muted">
          {t('moderation.reasonFilter')}
        </label>
        <Select
          id="filter-reason"
          name="reason"
          defaultValue={reason ?? ''}
          onChange={submitOnChange}
          className={fieldClass}
          key={`reason-${reason ?? ''}`}
        >
          <option value="">{t('moderation.allReasons')}</option>
          {REPORT_REASONS.map((value) => (
            <option key={value} value={value}>
              {translateDynamic(t, 'reason', value)}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="filter-status" className="text-sm text-fg-muted">
          {t('moderation.statusFilter')}
        </label>
        <Select
          id="filter-status"
          name="status"
          defaultValue={status ?? ''}
          onChange={submitOnChange}
          className={fieldClass}
          key={`status-${status ?? ''}`}
        >
          <option value="">{t('moderation.allStatuses')}</option>
          {REPORT_STATUSES.map((value) => (
            <option key={value} value={value}>
              {translateDynamic(t, 'status', value)}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="filter-type" className="text-sm text-fg-muted">
          {t('moderation.typeFilter')}
        </label>
        <Select
          id="filter-type"
          name="entity_type"
          defaultValue={entityType ?? ''}
          onChange={submitOnChange}
          className={fieldClass}
          key={`type-${entityType ?? ''}`}
        >
          <option value="">{t('moderation.allTypes')}</option>
          {ENTITY_TYPES.map((value) => (
            <option key={value} value={value}>
              {translateDynamic(t, 'entityType', value)}
            </option>
          ))}
        </Select>
      </div>
      {entitySuggestKind(entityType as never) ? (
        <Autocomplete
          key={`entity-${entityType}-${entityId ?? ''}`}
          kind={entitySuggestKind(entityType as never)!}
          mode="pick"
          name="entity_id"
          label={t('moderation.entityFilter')}
          defaultValue={entityId ?? ''}
          submitOnChange
          className="sm:min-w-56"
          testId="moderation-entity"
        />
      ) : (
        entityId && <input type="hidden" name="entity_id" value={entityId} />
      )}
      <Autocomplete
        key={`reporter-${reporterId ?? ''}`}
        kind="user"
        mode="pick"
        name="reporter_id"
        label={t('moderation.reporterFilter')}
        defaultValue={reporterId ?? ''}
        submitOnChange
        className="sm:min-w-56"
        testId="moderation-reporter"
      />
      <button
        type="submit"
        className="bg-accent hover:bg-accent-hover text-on-accent rounded px-4 py-2 font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-focus"
      >
        {t('moderation.applyFilters')}
      </button>
      {(status || entityType || reason || entityId || reporterId) && (
        <Link href="/moderation" className={`${linkClass} py-2`}>
          {t('moderation.clearFilters')}
        </Link>
      )}
    </ListForm>
  );
}
