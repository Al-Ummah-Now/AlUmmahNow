import HelpTopicRoute from '../page';
import { getHelpNetworks } from '@/lib/help/social-server';

jest.mock('@/lib/help/social-server', () => ({ getHelpNetworks: jest.fn() }));
jest.mock('@/components/help/HelpTopicPage', () => ({ HelpTopicPage: () => null }));

it.each(['en', 'ar'])('renders an ordinary %s topic without reading social networks', async (locale) => {
  jest.mocked(getHelpNetworks).mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return [];
  });
  const started = performance.now();
  await HelpTopicRoute({ params: Promise.resolve({ locale, topic: 'creating' }) });
  console.info('Help topic handler (100 ms network fixture)', locale, performance.now() - started);
  expect(getHelpNetworks).not.toHaveBeenCalled();
});
