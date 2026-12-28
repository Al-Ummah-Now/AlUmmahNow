import { render, screen } from '@testing-library/react';
import Comment from '..';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));

it('says that the writer changed a waiting comment before it was approved', () => {
  const props = { author: 'Sara', text: 'Swapped', time: 'now', avatar: '/a.png', isHeld: true, onApprove: jest.fn() };
  const { rerender } = render(<Comment {...props} />);
  expect(screen.queryByTestId('comment-text-changed')).toBeNull();
  rerender(<Comment {...props} textChanged />);
  expect(screen.getByTestId('comment-text-changed')).toHaveTextContent('nothing was published');
  expect(screen.getByTestId('comment-approve')).toBeEnabled();
});
