import { act, fireEvent, render, screen } from '@testing-library/react';
import { PostType } from '@al-ummah/shared-types';
import PostForm from '../PostForm';
import { updateCommunityPost } from '@/lib/api/community-posts';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', locale: 'en', isRTL: false }),
}));
jest.mock('@/hooks/useHumanCheck', () => ({ useHumanCheck: () => ({ ensureHuman: jest.fn() }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: null }) }));
jest.mock('@/lib/api/community-posts', () => ({ createCommunityPost: jest.fn(), updateCommunityPost: jest.fn() }));

const update = jest.mocked(updateCommunityPost);
const save = () => act(async () => { fireEvent.click(screen.getByTestId('post-save')); });

it.each([
  ['article-title', { type: PostType.ARTICLE, article: { title: 'A', body: 'Text' } }, (title: string) => ({ article: expect.objectContaining({ title }) })],
  ['link-title', { type: PostType.LINK, link: { url: 'https://example.com', title: 'A' } }, (title: string) => ({ link: expect.objectContaining({ title }) })],
])('%s: a long title is saved whole; one over the cap is refused with a clear message, never cut', async (id, post, sent) => {
  update.mockReset().mockResolvedValue({ success: true } as never);
  render(<PostForm locale="en" channelId="c1" post={{ id: 'p1', channelId: 'c1', visibility: 'public', commentsEnabled: true, ...post } as never} />);
  const title = document.getElementById(id) as HTMLInputElement;
  expect(title).not.toHaveAttribute('maxlength');
  fireEvent.change(title, { target: { value: 'x'.repeat(1001) } });
  // Under the field, as it is typed, and only there inside the form
  expect(title.parentElement).toContainElement(screen.getByTestId('post-title-error'));
  await save();
  expect(screen.queryByTestId('new-post-error')).toBeNull();
  expect(screen.getByTestId('post-save-error')).toHaveTextContent('A title can have up to 1,000 characters');
  expect(update).not.toHaveBeenCalled();
  fireEvent.change(title, { target: { value: 'x'.repeat(1000) } });
  expect(screen.queryByTestId('post-title-error')).toBeNull();
  await save();
  expect(update).toHaveBeenCalledWith('c1', 'p1', expect.objectContaining(sent('x'.repeat(1000))), expect.anything());
});
