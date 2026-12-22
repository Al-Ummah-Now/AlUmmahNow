'use client';

import { useEffect, useRef, type ComponentPropsWithoutRef, type RefObject } from 'react';

/**
 * The field for every key, token and secret an admin types in (#2616). Write-only: the element is uncontrolled, because
 * React mirrors a controlled value into the page's markup (an input's `value` attribute, a textarea's text), where a
 * page dump or an extension reads it. The parent still keeps what was typed (`value` + `onChange`); a value the parent
 * sets itself (emptied after a save, read from a file) goes to the element's property only.
 */
function useWriteOnly(value: string): RefObject<(HTMLInputElement & HTMLTextAreaElement) | null> {
  const ref = useRef<(HTMLInputElement & HTMLTextAreaElement) | null>(null);
  const last = useRef(value);
  useEffect(() => {
    // Typed before the page hydrated: the text is still in the element, and React has not told the parent of it
    const el = ref.current as (HTMLInputElement & { _valueTracker?: { setValue(v: string): void } }) | null;
    if (!el?.value) return;
    el._valueTracker?.setValue('');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, []);
  useEffect(() => {
    if (last.current === value) return;
    last.current = value;
    if (ref.current && ref.current.value !== value) ref.current.value = value;
  }, [value]);
  return ref;
}

const quiet = { autoComplete: 'off', autoCapitalize: 'off', spellCheck: false } as const;

type Own = 'value' | 'defaultValue' | 'type';

export function SecretInput({ value, ...props }: Omit<ComponentPropsWithoutRef<'input'>, Own> & { value: string }) {
  const ref = useWriteOnly(value);
  return <input dir="ltr" {...quiet} {...props} ref={ref} type="password" defaultValue="" />;
}

/** A secret of several lines (a service account's JSON) */
export function SecretTextarea({ value, ...props }: Omit<ComponentPropsWithoutRef<'textarea'>, Own> & { value: string }) {
  const ref = useWriteOnly(value);
  return <textarea {...quiet} {...props} ref={ref} defaultValue="" />;
}
