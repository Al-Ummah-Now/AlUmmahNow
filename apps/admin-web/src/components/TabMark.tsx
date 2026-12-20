/**
 * A tab's mark in a tab row (PriorityTabs), and More's for the tabs in its menu: a red "!" for a value to fix, else a
 * dot for unsaved changes. One look for every page whose tabs share one draft (Mobile apps, Captions & translation).
 */
export type TabMarkKind = 'problem' | 'unsaved' | null;

interface TabMarkProps {
  mark: TabMarkKind;
  /** Accessible names: the mark is an image inside the tab */
  problemLabel: string;
  unsavedLabel: string;
  /** `<testIdPrefix>-problem-<id>` / `<testIdPrefix>-unsaved-<id>` */
  testIdPrefix: string;
  id: string;
}

export function TabMark({ mark, problemLabel, unsavedLabel, testIdPrefix, id }: TabMarkProps) {
  if (mark === 'problem') {
    return (
      <span role="img" aria-label={problemLabel} data-testid={`${testIdPrefix}-problem-${id}`} data-pill="danger" data-help-exempt="inside a tab button, named Values to fix; the save error says it too" className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-danger-bg px-1.5 text-xs font-bold text-danger-fg">
        !
      </span>
    );
  }
  if (mark === 'unsaved') {
    return <span role="img" aria-label={unsavedLabel} data-testid={`${testIdPrefix}-unsaved-${id}`} data-help-exempt="inside a tab button, named Unsaved changes; Save says it too" className="inline-block h-2 w-2 rounded-full bg-accent" />;
  }
  return null;
}
