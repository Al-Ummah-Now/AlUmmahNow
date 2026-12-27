/** Who a post is for: everyone or the channel's subscribers. An older post for members shows its state and can be given an audience. */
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

const form = (post?: Record<string, unknown>) =>
  render(<PostForm locale="en" channelId="c1" post={post && ({ id: 'p1', channelId: 'c1', type: PostType.TEXT, content: 'Hello', commentsEnabled: true, ...post } as never)} />);
const audience = () => screen.getByLabelText('Visibility').closest('.tsf')!.querySelector('select') as HTMLSelectElement;
const choices = () => Array.from(audience().options).filter((o) => !o.disabled).map((o) => o.value);

beforeEach(() => update.mockReset().mockResolvedValue({ success: true } as never));

it.each(['public', 'subscribers'])('a %s post offers everyone and subscribers, nothing else', async (visibility) => {
  form({ visibility });
  expect(audience().options).toHaveLength(2);
  expect(choices()).toEqual(['public', 'subscribers']);
  await save();
  expect(update).toHaveBeenCalledWith('c1', 'p1', expect.objectContaining({ visibility }), expect.anything());
});

it('an older members post shows who sees it, saves without an audience, and takes a new one', async () => {
  form({ visibility: 'members' });
  expect(audience().selectedOptions[0]).toHaveTextContent('Your channel team only');
  expect(choices()).toEqual(['public', 'subscribers']);
  await save();
  expect(update.mock.calls[0]![2]).not.toHaveProperty('visibility');
  fireEvent.change(audience(), { target: { value: 'subscribers' } });
  expect(screen.queryByText('Your channel team only')).toBeNull();
  await save();
  expect(update).toHaveBeenLastCalledWith('c1', 'p1', expect.objectContaining({ visibility: 'subscribers' }), expect.anything());
});
