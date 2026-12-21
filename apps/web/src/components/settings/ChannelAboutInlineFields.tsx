'use client';

/**
 * The channel's About details (Story 29.1) edited in place under the channel header
 * in Studio's Customisation → Profile, where they appear: links,
 * contact email and location, laid out like the public About tab. In edit
 * mode each link row opens in place (title + URL, Escape restores the row's
 * previous values and closes it), and contact/location are inline fields.
 * Controlled: values are drafts saved by the page. Handles and URLs are LTR.
 */

import React, { useRef, useState } from 'react';
import { CHANNEL_LINK_TITLE_MAX, fillTemplate, formatInteger, LINK_TITLE_TOO_LONG, longerThan, MAX_CHANNEL_LINKS } from '@al-ummah/shared-types';
import { Link2, Mail, MapPin, Pencil, Plus, Check, X } from 'lucide-react';
import { Trash2 } from '@/components/ui/lucide-legacy-icons';
import { useLanguage } from '@/hooks/useLanguage';
import type { ChannelLink } from '@/lib/api/channel-profile';
import { InlineEditField } from '@/components/inlineEdit/InlineEditField';
import type { HandleStatus } from '@/components/settings/useHandleAvailability';
import { cn } from '@/lib/utils';

export type { HandleStatus } from '@/components/settings/useHandleAvailability';
import { apiErrorMessage } from '@/lib/brand';

export interface ChannelAboutValues {
  handle: string;
  links: ChannelLink[];
  contactEmail: string;
  location: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidLink(link: ChannelLink): boolean {
  const title = link.title.trim();
  const url = link.url.trim();
  if (!title || !url || longerThan(title, CHANNEL_LINK_TITLE_MAX) || url.length > 500) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isValidContactEmail(email: string): boolean {
  return email.trim() === '' || EMAIL_PATTERN.test(email.trim());
}

/** A row the owner started filling in but that is not a valid link yet */
export function isIncompleteLink(link: ChannelLink): boolean {
  return (link.title.trim() !== '' || link.url.trim() !== '') && !isValidLink(link);
}

/** True when the About fields can be submitted. */
export function canSubmitAboutFields(value: ChannelAboutValues, status: HandleStatus): boolean {
  const linksOk = value.links.every((l) => !isIncompleteLink(l));
  const handleOk = status.state !== 'unavailable' && status.state !== 'checking';
  return linksOk && handleOk && isValidContactEmail(value.contactEmail);
}

function linkHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

type AboutDetails = Omit<ChannelAboutValues, 'handle'>;

interface ChannelAboutInlineFieldsProps {
  value: AboutDetails;
  onChange: (patch: Partial<AboutDetails>) => void;
  editable: boolean;
  dirty?: Partial<Record<keyof AboutDetails, boolean>>;
}

const inputClass =
  'w-full min-h-11 px-3 py-2 rounded-lg border border-border bg-background text-foreground text-base ' +
  'focus:outline-none focus:border-[var(--inline-edit-ring)] focus:shadow-[0_0_0_4px_var(--inline-edit-glow)]';

export function ChannelAboutInlineFields({ value, onChange, editable, dirty }: ChannelAboutInlineFieldsProps) {
  const { t, lang } = useLanguage();
  const numLocale = lang === 'ar' ? 'ar' : 'en';
  const [openRow, setOpenRow] = useState<number | null>(null);
  const snapshotRef = useRef<{ index: number; link: ChannelLink; isNew: boolean } | null>(null);
  const links = value.links;

  const setLink = (index: number, patch: Partial<ChannelLink>) =>
    onChange({ links: links.map((l, i) => (i === index ? { ...l, ...patch } : l)) });

  const openExistingRow = (index: number) => {
    snapshotRef.current = { index, link: { ...links[index] }, isNew: false };
    setOpenRow(index);
  };

  const removeLink = (index: number) => {
    onChange({ links: links.filter((_, i) => i !== index) });
    snapshotRef.current = null;
    setOpenRow(null);
  };

  const addLink = () => {
    const nextIndex = links.length;
    snapshotRef.current = { index: nextIndex, link: { title: '', url: '' }, isNew: true };
    onChange({ links: [...links, { title: '', url: '' }] });
    setOpenRow(nextIndex);
  };

  const closeRow = (index: number) => {
    const link = links[index];
    if (link && !link.title.trim() && !link.url.trim()) {
      removeLink(index);
    } else {
      snapshotRef.current = null;
      setOpenRow(null);
    }
  };

  const cancelRow = (index: number) => {
    const snap = snapshotRef.current;
    if (snap && snap.index === index) {
      if (snap.isNew) {
        removeLink(index);
        return;
      }
      onChange({ links: links.map((l, i) => (i === index ? snap.link : l)) });
    }
    snapshotRef.current = null;
    setOpenRow(null);
  };

  const emailInvalid = !isValidContactEmail(value.contactEmail);

  return (
    <section aria-labelledby="about-editor-heading" className="space-y-8" data-testid="channel-about-fields">
      <div>
        <h2 id="about-editor-heading" className="text-xl font-semibold text-foreground">
          {t.inlineEdit.aboutHeading}
        </h2>
        {editable && <p className="text-sm text-muted-foreground mt-1">{t.inlineEdit.aboutHelp}</p>}
      </div>

      {/* Links */}
      <section aria-labelledby="about-editor-links" className={cn(dirty?.links && 'ps-3 border-s-2 border-[var(--inline-edit-ring)]')}>
        <h3 id="about-editor-links" className="text-sm font-medium text-muted-foreground mb-2">
          {t.channel.links}
          {editable && <span className="font-normal"> · {fillTemplate(numLocale, t.channel.linksHelp, { max: MAX_CHANNEL_LINKS })}</span>}
        </h3>
        {links.length === 0 && <p className="text-sm text-muted-foreground mb-2">{editable ? t.inlineEdit.noLinks : t.channel.noLinks}</p>}
        <ul className="space-y-1">
          {links.map((link, index) => {
            const incomplete = isIncompleteLink(link);
            const open = editable && (openRow === index || incomplete);
            const n = formatInteger(numLocale, index + 1);
            return (
              <li key={index} data-testid="channel-link-row">
                {open ? (
                  <div
                    className="inline-edit-target p-3"
                    data-editing="true"
                    data-invalid={incomplete ? 'true' : undefined}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        cancelRow(index);
                      }
                    }}
                  >
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={link.title}
                        dir={link.title ? 'auto' : undefined}
                        aria-label={`${t.channel.linkTitle} ${n}`}
                        placeholder={t.channel.linkTitle}
                        onChange={(e) => setLink(index, { title: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !incomplete) closeRow(index);
                        }}
                        className={cn(inputClass, 'sm:w-1/3')}
                        autoFocus={!link.title}
                      />
                      <input
                        type="url"
                        inputMode="url"
                        dir="ltr"
                        value={link.url}
                        maxLength={500}
                        aria-label={`${t.channel.linkUrl} ${n}`}
                        aria-invalid={incomplete}
                        placeholder="https://"
                        onChange={(e) => setLink(index, { url: e.target.value.trim() })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !incomplete) closeRow(index);
                        }}
                        className={cn(inputClass, 'flex-1')}
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                    </div>
                    {incomplete && (
                      <p className="mt-2 text-sm text-[var(--inline-edit-error)]" role="alert">
                        {longerThan(link.title.trim(), CHANNEL_LINK_TITLE_MAX) ? apiErrorMessage(LINK_TITLE_TOO_LONG, 400, numLocale) : t.channel.invalidLinkUrl}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => closeRow(index)}
                        disabled={incomplete}
                        className="b b-primary inline-flex items-center gap-1.5 min-h-10 px-3 text-sm"
                      >
                        <Check className="w-4 h-4" aria-hidden="true" />
                        <span>{t.inlineEdit.done}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => cancelRow(index)}
                        className="b b-secondary inline-flex items-center gap-1.5 min-h-10 px-3 text-sm"
                      >
                        <X className="w-4 h-4" aria-hidden="true" />
                        <span>{t.inlineEdit.cancel}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeLink(index)}
                        className="b b-ghost inline-flex items-center gap-1.5 min-h-10 px-3 text-sm"
                        aria-label={t.channel.removeLink.replace('{n}', n)}
                      >
                        <Trash2 className="w-4 h-4" aria-hidden="true" />
                        <span>{t.common.delete}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="group flex items-center gap-2 min-h-10">
                    <Link2 className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                    {editable ? (
                      <button
                        type="button"
                        onClick={() => openExistingRow(index)}
                        className="inline-edit-target min-w-0 text-start px-1 -mx-1 text-[var(--fanous-color-accent)] break-words"
                      >
                        {link.title}
                      </button>
                    ) : (
                      <a
                        href={link.url}
                        target="_blank"
                        rel="nofollow noopener noreferrer ugc"
                        className="min-w-0 text-[var(--fanous-color-accent)] hover:underline break-words"
                      >
                        {link.title}
                      </a>
                    )}
                    <span className="ms-1 text-xs text-muted-foreground truncate" dir="ltr">
                      {linkHost(link.url)}
                    </span>
                    {editable && (
                      <button
                        type="button"
                        onClick={() => openExistingRow(index)}
                        aria-label={t.inlineEdit.editField.replace('{field}', link.title || `${t.channel.linkTitle} ${n}`)}
                        className="inline-edit-pencil shrink-0 inline-flex items-center justify-center w-9 h-9 rounded-full text-[var(--inline-edit-ring)] hover:bg-muted"
                      >
                        <Pencil className="w-4 h-4" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {editable && links.length < MAX_CHANNEL_LINKS && (
          <button
            type="button"
            onClick={addLink}
            className="mt-2 inline-flex items-center gap-2 min-h-10 px-3 rounded-lg border border-dashed border-[var(--inline-edit-hint)] text-sm font-medium text-foreground hover:border-[var(--inline-edit-ring)]"
            data-testid="channel-add-link"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            {t.channel.addLink}
          </button>
        )}
      </section>

      {/* Contact email and location */}
      <section aria-labelledby="about-editor-details" className="space-y-3">
        <h3 id="about-editor-details" className="text-sm font-medium text-muted-foreground">
          {t.channel.aboutDetails}
        </h3>
        <div className="flex items-start gap-2 text-foreground">
          <Mail className="w-4 h-4 mt-1.5 text-muted-foreground shrink-0" aria-hidden="true" />
          <div className="flex-1 min-w-0">
            <InlineEditField
              value={value.contactEmail}
              dir="ltr"
              onCommit={(v) => onChange({ contactEmail: v.trim() })}
              transform={(v) => v.trim()}
              label={t.channel.contactEmail}
              editable={editable}
              inputType="email"
              maxLength={254}
              validate={(v) => (isValidContactEmail(v) ? null : t.channel.invalidEmail)}
              emptyText={t.inlineEdit.addContactEmail}
              className="text-base"
              dirty={dirty?.contactEmail}
              testId="channel-contact"
              inputTestId="channel-contact-input"
            />
            {editable && (
              <p className={cn('text-xs mt-1', emailInvalid ? 'text-[var(--inline-edit-error)]' : 'text-muted-foreground')}>
                {emailInvalid ? t.channel.invalidEmail : t.channel.contactEmailHelp}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-start gap-2 text-foreground">
          <MapPin className="w-4 h-4 mt-1.5 text-muted-foreground shrink-0" aria-hidden="true" />
          <div className="flex-1 min-w-0">
            <InlineEditField
              value={value.location}
              onCommit={(v) => onChange({ location: v.trim() })}
              label={t.channel.location}
              editable={editable}
              maxLength={100}
              placeholder={t.channel.locationPlaceholder}
              emptyText={t.inlineEdit.addLocation}
              className="text-base"
              dirty={dirty?.location}
              testId="channel-location"
              inputTestId="channel-location-input"
            />
          </div>
        </div>
      </section>
    </section>
  );
}

export default ChannelAboutInlineFields;
