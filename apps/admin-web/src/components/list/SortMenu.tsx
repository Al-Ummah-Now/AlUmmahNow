'use client';

/**
 * The sorts of a list as a menu on a phone, where a stacked table shows no headers (SortHeader); from md a way back
 * to the list's own order, which no column has. The sort is in the URL, and changing it goes to the first page.
 */
import { useId } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import Link from '@/components/AppLink';
import { Select } from '@/components/select/Select';
import { fieldClass, linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { sortHref } from '@/lib/list/sort';

export function SortMenu({ value, standard, options }: { value: string; /** The order the list opens in */ standard: string; options: readonly { value: string; label: string }[] }) {
  const { t } = useLanguage();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? '';
  const id = useId();
  const hrefFor = (sort: string) => sortHref(pathname, search, sort, standard);
  return (
    <div className="mb-3" data-testid="sort-menu">
      <div className="flex items-center gap-2 md:hidden">
        <label htmlFor={id} className="whitespace-nowrap text-sm text-fg-muted">{t('list.sort.label')}</label>
        <Select id={id} value={value} onChange={(e) => router.push(hrefFor(e.target.value), { scroll: false })} className={`${fieldClass} min-w-0 flex-1`} data-testid="sort-select">
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      </div>
      {value !== standard && (
        <Link href={hrefFor(standard)} scroll={false} className={`${linkClass} hidden text-sm md:inline`} data-testid="sort-back">
          {t('list.sort.back', { order: options.find((o) => o.value === standard)?.label ?? '' })}
        </Link>
      )}
    </div>
  );
}
