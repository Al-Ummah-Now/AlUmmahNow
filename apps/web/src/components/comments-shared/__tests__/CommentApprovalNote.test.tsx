/** The creator's note while every new comment on the site waits for its channel. */
import { render, screen } from '@testing-library/react';
import { CommentApprovalNote } from '../CommentApprovalNote';

let approval = false;
let lang: 'en' | 'ar' = 'en';
jest.mock('@/lib/comments/approval-policy', () => ({ useCommentApproval: () => approval }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: lang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS }),
}));

it('shows nothing while the switch is off', () => {
  approval = false;
  const { container } = render(<CommentApprovalNote about="setting" />);
  expect(container).toBeEmptyDOMElement();
});

it('says the own setting is kept, and where comments wait, in both languages', () => {
  approval = true;
  lang = 'en';
  render(<><CommentApprovalNote about="setting" /><CommentApprovalNote about="queue" /></>);
  const [setting, queue] = screen.getAllByTestId('comment-approval-note');
  expect(setting).toHaveTextContent('Your own setting stays saved');
  // The tab's own name
  expect(queue).toHaveTextContent('“Held for review”');
});

it('Arabic names the same tab', () => {
  approval = true;
  lang = 'ar';
  render(<CommentApprovalNote about="queue" />);
  expect(screen.getByTestId('comment-approval-note')).toHaveTextContent('«بانتظار المراجعة»');
});
