'use client';

import { useId } from 'react';

/** One on/off setting: a toggle with its name and what it does beside it. */
export function Switch({ label, help, checked, disabled, onChange, testId, setting, bare = false }: { label: string; help?: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; testId: string; /** Its name in the settings search (lib/settings-search) */ setting?: string; /** Only the toggle is seen, where the place says what it is: a table's column */ bare?: boolean }) {
  const id = useId();
  return (
    <div data-setting={setting} className="flex items-start gap-3">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={help ? `${id}-help` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-primary ${checked ? 'bg-accent' : 'bg-surface-2'}`}
        data-testid={testId}
        data-checked={checked ? 'true' : 'false'}
      >
        <span aria-hidden="true" className={`absolute top-0.5 size-[1.125rem] rounded-full bg-surface shadow transition-all ${checked ? 'start-[1.375rem]' : 'start-0.5'}`} />
      </button>
      <div className={bare ? 'sr-only' : undefined}>
        <label id={`${id}-label`} htmlFor={id} className="text-sm font-medium text-fg">{label}</label>
        {help && <p id={`${id}-help`} className="text-xs text-fg-muted">{help}</p>}
      </div>
    </div>
  );
}
