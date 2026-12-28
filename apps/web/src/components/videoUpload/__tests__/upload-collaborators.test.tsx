/** The upload form stops at the number of collaborators the server takes now, not at the built-in one (AUN-958). */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { EN_TRANSLATIONS as mockEn } from '@al-ummah/shared-types';
import VideoUpload from '..';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockEn, lang: 'en', dir: 'ltr', isRTL: false }) }));
jest.mock('@/hooks/useCreatorAccess', () => ({ markCreatorTermsRequired: jest.fn(), refreshCreatorAccess: jest.fn() }));
jest.mock('@/lib/upload/fingerprint', () => ({ tryFileFingerprint: jest.fn().mockResolvedValue('fp') }));
jest.mock('@/lib/upload/picked-file', () => ({ checkPickedFile: jest.fn().mockResolvedValue({ kind: 'new' }) }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: jest.fn(), getClientAuthHeaders: jest.fn() }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('@/lib/version-skew/VersionSkewProvider', () => ({ useHoldReloadWhile: jest.fn() }));
jest.mock('@/hooks/useLeaveGuard', () => ({ useLeaveGuard: () => null }));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ features: { collaborations: true } }) }));
jest.mock('@/hooks/useCategorySuggestion', () => ({ useCategorySuggestion: () => ({ suggestion: null, loading: false }) }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
jest.mock('../ThumbnailUploadSection', () => ({ ThumbnailUploadSection: () => null }));
jest.mock('../CategorySelector', () => ({ CategorySelector: () => null }));
jest.mock('../TemplateSelector', () => ({ TemplateSelector: () => null }));
jest.mock('../ScheduleDateTimeSelector', () => ({ ScheduleDateTimeSelector: () => null }));
jest.mock('../PlaylistPicker', () => ({ PlaylistPicker: () => null }));
jest.mock('@/components/ui/Autocomplete', () => ({
  Autocomplete: ({ onSelect }: { onSelect: (option: unknown) => void }) => {
    const add = () => { const id = `k${Math.random()}`; onSelect({ id, value: { id, name: id } }); };
    return <button type="button" onClick={add}>add one</button>;
  },
}));

async function addUntilFull(max?: number) {
  render(<VideoUpload channel={{ id: 'ch1', name: 'Noor' }} maxCollaborators={max} onUploadComplete={jest.fn()} onProgress={jest.fn()} onError={jest.fn()} />);
  await act(async () => { fireEvent.change(screen.getByTestId('upload-file-input'), { target: { files: [new File(['x'], 'evening.mp4', { type: 'video/mp4' })] } }); });
  // The tags field has a search box too
  const field = within(await screen.findByTestId('collaborators-field'));
  for (let i = 0; i < 25 && field.queryByText('add one'); i++) fireEvent.click(field.getByText('add one'));
  expect(screen.getByTestId('collab-full')).toBeInTheDocument();
  return screen.getAllByTestId('collab-row').length;
}

it.each([[3, 3], [15, 15], [undefined, 10]])('a limit of %s takes %s channels', async (max, count) => {
  expect(await addUntilFull(max)).toBe(count);
});
