'use client';

/**
 * The ways into the Features page's groups: the overview (one card per group, what it covers, how many
 * are on and how many need attention) and the bar of groups that stays under the admin header.
 */
import { useEffect, useRef, useState } from 'react';
import { FEATURE_GROUP_TEXT, type FeatureGroup } from '@al-ummah/shared-types';
import { groupAnchor, type GroupOverview } from '@/lib/features/page-model';
import { useLanguage } from '@/i18n/I18nProvider';
import { PriorityTabs } from '@/components/PriorityTabs';
import { Icon, type IconName } from '@/components/shell/icons';

const GROUP_ICON: Record<FeatureGroup, IconName> = {
  uploads: 'request',
  organize: 'list',
  channels: 'people',
  live: 'tv',
  shorts: 'film',
  captions: 'chat',
  sharing: 'globe',
  watching: 'phone',
  islamic: 'clock',
  accounts: 'user',
  admin: 'sliders',
};

export function GroupCards({ groups, onJump }: { groups: readonly GroupOverview[]; onJump: (id: FeatureGroup) => void }) {
  const { t, locale } = useLanguage();
  return (
    <section aria-labelledby="features-overview" className="mb-6">
      <h2 id="features-overview" className="sr-only">
        {t('features.overview')}
      </h2>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="features-overview">
        {groups.map((group) => (
          <li key={group.id} className="flex">
            <a
              href={`#${groupAnchor(group.id)}`}
              onClick={(event) => {
                event.preventDefault();
                onJump(group.id);
              }}
              className="flex w-full min-w-0 items-start gap-3 rounded-xl border border-border bg-surface px-4 py-3.5 shadow-sm transition hover:border-accent hover:bg-surface-hover hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none"
              data-solid-surface
              data-testid="features-group-card"
              data-group={group.id}
            >
              <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-link">
                <Icon name={GROUP_ICON[group.id]} className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold text-fg">{FEATURE_GROUP_TEXT[group.id].name[locale]}</span>
                <span className="mt-0.5 block text-sm text-fg-muted [text-wrap:pretty]">{FEATURE_GROUP_TEXT[group.id].covers[locale]}</span>
                <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span className="font-medium text-fg" data-testid="features-card-count">
                    {t('features.groupOn', { on: group.on, total: group.total })}
                  </span>
                  {group.attention > 0 && <AttentionChip count={group.attention} />}
                </span>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function AttentionChip({ count }: { count: number }) {
  const { t } = useLanguage();
  return (
    <span className="inline-flex items-center gap-1 rounded bg-chip-pending-bg px-2 py-0.5 text-sm font-medium text-chip-pending-fg" data-help-exempt="its words say what it is" data-testid="features-attention-count" data-count={count}>
      <Icon name="alert" className="size-3.5" />
      {t('features.attention', { count })}
    </span>
  );
}

const TAB = 'inline-flex min-h-11 items-center whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus md:min-h-9';

/** The last group that starts in the upper part of the screen; none above the first group; the last one at the page's end. */
function groupInView(ids: readonly FeatureGroup[], line: number): FeatureGroup | null {
  if (window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) return ids[ids.length - 1] ?? null;
  let current: FeatureGroup | null = null;
  for (const id of ids) {
    const heading = document.getElementById(groupAnchor(id));
    if (heading && heading.getBoundingClientRect().top <= line) current = id;
  }
  return current;
}

export function GroupNav({ ids, onJump }: { ids: readonly FeatureGroup[]; onJump: (id: FeatureGroup) => void }) {
  const { t, locale } = useLanguage();
  const [current, setCurrent] = useState<FeatureGroup | null>(null);
  /** A group just picked stays the current one until the admin scrolls: the page's last groups can't reach the bar */
  const picked = useRef(false);
  const signature = ids.join(' ');

  useEffect(() => {
    let frame = 0;
    const list = signature.split(' ').filter(Boolean) as FeatureGroup[];
    const read = () => {
      frame = 0;
      if (picked.current) return;
      setCurrent(groupInView(list, window.innerHeight * 0.45));
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(read);
    };
    const onHand = () => {
      picked.current = false;
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    window.addEventListener('wheel', onHand, { passive: true });
    window.addEventListener('touchmove', onHand, { passive: true });
    window.addEventListener('keydown', onHand);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      window.removeEventListener('wheel', onHand);
      window.removeEventListener('touchmove', onHand);
      window.removeEventListener('keydown', onHand);
    };
  }, [signature]);

  // Under the shell's header: 3.5rem on phones, 4rem from 640 px (aun-nav.css)
  return (
    <div className="sticky top-14 z-20 mb-4 rounded-lg border sm:top-16 border-border bg-surface p-1 shadow-md" data-solid-surface data-testid="features-group-bar">
      <PriorityTabs
        label={t('features.groupsNav')}
        testId="features-groups"
        tabTestIdPrefix="features-group-tab-"
        tabClassName={TAB}
        currentClassName="bg-accent text-on-accent"
        idleClassName="text-fg-muted hover:bg-surface-hover hover:text-fg"
        rowClassName="gap-1"
        currentButtons
        onSelect={(id) => {
          picked.current = true;
          setCurrent(id as FeatureGroup);
          onJump(id as FeatureGroup);
        }}
        tabs={ids.map((id) => ({ id, label: FEATURE_GROUP_TEXT[id].name[locale], current: id === current }))}
      />
    </div>
  );
}
