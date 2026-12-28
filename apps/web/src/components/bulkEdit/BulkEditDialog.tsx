/**
 * Bulk edit of selected videos (Epic 5.3): visibility, category and tags.
 * Collects the form; the page sends it (POST /api/videos/bulk-update) and
 * reports the per-video results.
 */
'use client';

import { fillTemplate, tagFieldTranslations } from '@al-ummah/shared-types';
import { TagField } from '@/components/tags/TagField';
import { tagProblem } from '@/lib/tags/field';
import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import React, { useEffect, useState } from 'react';
import { useVideoCategories } from '@/hooks/useVideoCategories';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useLanguage } from '@/hooks/useLanguage';
import {
  buildBulkChanges,
  CLEAR_CATEGORY,
  EMPTY_BULK_EDIT,
  type BulkEditForm,
  type BulkVideoChanges,
} from '@/lib/dashboard/bulk-edit';

interface BulkEditDialogProps {
  open: boolean;
  count: number;
  onOpenChange: (open: boolean) => void;
  /** Resolves when the request finished (the dialog closes on success). */
  onApply: (changes: BulkVideoChanges) => Promise<boolean>;
  /** A field changed: what was refused before is not what the form says now. */
  onEdit?: () => void;
  /** Tags of the selected videos (suggested for "remove") */
  selectedTags?: string[];
  /** The channel whose tags are suggested for "add" */
  channelId?: string | null;
  /** Said above the buttons (what keeps the last try from finishing). */
  notice?: React.ReactNode;
}

const fieldClass =
  'mt-1 block w-full min-h-11 rounded-md border border-gray-300 bg-white px-3 text-sm text-gray-900 ' +
  'dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-600';

export function BulkEditDialog({ open, count, onOpenChange, onApply, onEdit, selectedTags = [], channelId, notice }: BulkEditDialogProps) {
  const { t, lang, isRTL } = useLanguage();
  const { active: activeCategories } = useVideoCategories();
  const b = t.bulkEdit;
  const [form, setForm] = useState<BulkEditForm>(EMPTY_BULK_EDIT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setForm(EMPTY_BULK_EDIT);
      setError(null);
    }
  }, [open]);

  const set = <K extends keyof BulkEditForm>(key: K, value: BulkEditForm[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    onEdit?.();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (tagProblem(form.addTags) || tagProblem(form.removeTags)) {
      setError(tagFieldTranslations(lang).notAdded);
      return;
    }
    const changes = buildBulkChanges(form);
    if (!changes) {
      setError(b.nothingToApply);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ok = await onApply(changes);
      if (ok) onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir={isRTL ? 'rtl' : 'ltr'} data-testid="bulk-edit-dialog">
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{fillTemplate(lang === 'ar' ? 'ar' : 'en-US', b.title, { count })}</DialogTitle>
            <DialogDescription>{b.description}</DialogDescription>
          </DialogHeader>

          <div className="mt-4 space-y-4">
            <label className="block text-sm font-medium">
              {b.visibility}
              <ThemedSelectField className={fieldClass} value={form.visibility} onChange={(e) => set('visibility', e.target.value as BulkEditForm['visibility'])} data-testid="bulk-edit-visibility">
                <option value="">{b.noChange}</option>
                <option value="public">{b.public}</option>
                <option value="unlisted">{b.unlisted}</option>
                <option value="private">{b.private}</option>
              </ThemedSelectField>
            </label>

            <label className="block text-sm font-medium">
              {b.category}
              <ThemedSelectField className={fieldClass} value={form.category} onChange={(e) => set('category', e.target.value)} data-testid="bulk-edit-category">
                <option value="">{b.noChange}</option>
                <option value={CLEAR_CATEGORY}>{b.clearCategory}</option>
                {activeCategories.map((c) => (
                  <option key={c.value} value={c.value}>{c.label[lang === 'ar' ? 'ar' : 'en']}</option>
                ))}
              </ThemedSelectField>
            </label>

            <TagField value={form.addTags} onChange={(v) => set('addTags', v)} channelId={channelId} label={b.addTags} testId="bulk-edit-add-tags" />
            <TagField value={form.removeTags} onChange={(v) => set('removeTags', v)} choices={selectedTags} label={b.removeTags} hint={b.removeTagsHint} testId="bulk-edit-remove-tags" />

            {error && (
              <p role="alert" className="text-sm text-red-700 dark:text-red-400" data-testid="bulk-edit-error">{error}</p>
            )}
            {notice}
          </div>

          <DialogFooter className="mt-6 gap-2">
            <button type="button" onClick={() => onOpenChange(false)} className="min-h-11 rounded-md px-4 text-sm font-medium hover:bg-gray-100 dark:hover:bg-gray-700">
              {b.cancel}
            </button>
            <button type="submit" disabled={busy} data-testid="bulk-edit-apply" className="min-h-11 rounded-md bg-blue-700 px-4 text-sm font-medium text-white hover:bg-blue-800 aun-disabled-primary">
              {busy ? b.applying : b.apply}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default BulkEditDialog;
