'use client';

/** One upload's row: its title, how much is there, what it does, and what the person can do (lib/upload/row-view.ts). */
import React from 'react';
import { CheckCircle2, CircleAlert, Clock, Film, FolderOpen, Hourglass, Info, Pause, Play, Trash2, User, WifiOff, X } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import type { RowAction, RowIcon, RowView } from '@/lib/upload/row-view';
import '@/theme/upload-status.css';

const ICONS: Record<RowIcon, React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>> = {
  offline: WifiOff,
  turn: Hourglass,
  paused: Pause,
  person: User,
  clock: Clock,
  folder: FolderOpen,
  bin: Trash2,
  info: Info,
  check: CheckCircle2,
  alert: CircleAlert,
  cancelled: X,
};
const MAIN_ACTIONS = new Set<RowAction>(['signIn', 'choose', 'again', 'terms']);
const ACTION_ICONS: Partial<Record<RowAction, typeof Pause>> = { pause: Pause, resume: Play, cancel: X, remove: X };

export interface UploadRowProps {
  title: string;
  view: RowView;
  onAction: (action: RowAction) => void;
  /** "batch-file" gives batch-file-pause, batch-file-status and so on */
  testId: string;
  /** Before the film icon (the row's checkbox) */
  lead?: React.ReactNode;
  /** After the text: links */
  links?: React.ReactNode;
  /** Under the row: the file's own fields */
  children?: React.ReactNode;
  className?: string;
}

/** The names the buttons had before, kept for the tests that press them. */
const TEST_IDS: Partial<Record<RowAction, string>> = { again: 'retry' };

export function UploadRow({ title, view, onAction, testId, lead, links, children, className = '' }: UploadRowProps) {
  const { t } = useLanguage();
  const texts = t.uploadStatus.line;
  const labels: Record<RowAction, string> = {
    pause: texts.pause, resume: texts.resume, cancel: texts.cancel, remove: texts.remove, signIn: texts.signInButton, choose: texts.choose, again: texts.again, terms: texts.readTerms,
  };
  const Icon = view.icon ? ICONS[view.icon] : null;
  const said = view.more ? `${view.text} ${view.more}` : view.text;
  return (
    <div role="group" aria-label={title} className={`upq-row ${className}`} data-testid={`${testId}-row`} data-state={view.state} data-tone={view.tone}>
      <div className="upq-main">
        {lead && <div className="upq-lead">{lead}</div>}
        <Film className="upq-film" aria-hidden />
        <div className="upq-body">
          <h3 className="upq-title" data-testid={`${testId}-name`} title={title}><bdi>{title}</bdi></h3>
          {view.bar && (
            <div
              className="upq-bar"
              data-kind={view.bar}
              role="progressbar"
              aria-label={t.upload.uploadProgress}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={view.percent}
              aria-valuetext={said}
              data-testid={`${testId}-bar`}
            >
              <span style={{ inlineSize: `${view.percent}%` }} />
            </div>
          )}
          <div className="upq-text">
            {Icon && <Icon className="upq-icon" aria-hidden />}
            <div>
              <p className="upq-line" data-testid={`${testId}-status`}>{view.text}</p>
              {view.more && <p className="upq-more" data-testid={`${testId}-more`}>{view.more}</p>}
              {links}
            </div>
          </div>
        </div>
        {view.actions.length > 0 && (
          <div className="upq-actions">
            {view.actions.map((action) => {
              const ActionIcon = ACTION_ICONS[action];
              return (
                <button
                  key={action}
                  type="button"
                  className={`b ${MAIN_ACTIONS.has(action) ? 'b-primary' : 'b-secondary'}`}
                  onClick={() => onAction(action)}
                  aria-label={`${labels[action]}: ${title}`}
                  data-testid={`${testId}-${TEST_IDS[action] ?? action}`}
                >
                  {ActionIcon && <ActionIcon aria-hidden />}
                  <span>{labels[action]}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <p className="sr-only" role="status">{view.announce}</p>
      {children && <div className="upq-fields">{children}</div>}
    </div>
  );
}
