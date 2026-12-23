/** A Cloudflare meter's amount in the page's language: the Costs page and the Errors page's allowance alerts. */
import type { CfMeterKey } from '@al-ummah/shared-types';
import type { Translator } from '@/i18n/translate';
import type { OpsFormats } from '../operations/model';

/** A meter's usage in its own unit: GB-months for storage, seconds for containers, hours for Browser Run, else a count. */
export function usage(line: { key: CfMeterKey }, value: number, t: Translator, f: OpsFormats): string {
  const k = line.key;
  if (k.endsWith('_storage_gb')) return t('costs.cloudflare.gbMonths', { value: Math.abs(value) >= 1000 ? f.countNoun(value) : f.gb(value) });
  // Egress in GB, a terabyte from 1,000 GB (the allowance reads "1 TB", as Cloudflare prices it)
  if (k.startsWith('containers_egress_')) return Math.abs(value) >= 1000 ? t('costs.cloudflare.tb', { value: f.gb(value / 1000) }) : t('costs.cloudflare.gbAmount', { value: f.gb(value) });
  if (k === 'containers_vcpu_s') return t('costs.cloudflare.vcpuSeconds', { value: f.countNoun(value) });
  if (k === 'containers_memory_gib_s') return t('costs.cloudflare.gibSeconds', { value: f.countNoun(value) });
  if (k === 'containers_disk_gb_s' || k === 'do_gb_seconds') return t('costs.cloudflare.gbSeconds', { value: f.countNoun(value) });
  if (k === 'workers_ai_neurons') return t('costs.cloudflare.neurons', { value: f.countNoun(value) });
  // Hours agree with their number in Arabic («١٠ ساعات»)
  if (k === 'browser_hours') return t('costs.cloudflare.hours', { count: Math.floor(value * 10) / 10 });
  if (k === 'workers_cpu_ms') return t('costs.cloudflare.cpuMs', { value: f.countNoun(value) });
  // Operations and requests are whole: an account less our share can leave a fraction (779.1)
  return f.count(Math.round(value));
}
