/**
 * The template selector fills each language's text in that language: weekday and the channel's name
 * (Al-Ummah-Now/AlUmmahNowDesktop#177).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TemplateSelector } from '../TemplateSelector';
import { listTemplates } from '@/lib/api/upload-defaults';

jest.mock('@/lib/api/upload-defaults', () => ({ listTemplates: jest.fn() }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ isRTL: false, t: { common: { cancel: 'Cancel', confirm: 'Confirm' } } }),
}));

const NAMES = { channelName: 'Noor', channelNameLocalized: { en: 'Noor Channel', ar: 'قناة النور' } };

function serve(en: string, ar: string) {
  (listTemplates as jest.Mock).mockResolvedValue({
    templates: [{ id: 't1', userId: 'u1', name: 'T', isDefault: true, isActive: true, template: { title: en, titleLocalized: { en, ar } } }],
    defaultTemplateId: 't1',
  });
}

describe('TemplateSelector', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date(2026, 10, 10, 12), doNotFake: ['setTimeout', 'setInterval', 'queueMicrotask', 'nextTick', 'setImmediate'] }));
  afterEach(() => jest.useRealTimers());

  it('applies the default template with each language\'s channel name and weekday', async () => {
    serve('{{channel_name}}, {{weekday}}', '{{channel_name}}، {{weekday}}');
    const onApply = jest.fn();
    render(<TemplateSelector onTemplateApply={onApply} {...NAMES} />);
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply.mock.calls[0][0].titleLocalized).toEqual({ en: 'Noor Channel, Tuesday', ar: 'قناة النور، الثلاثاء' });
  });

  it('fills a template that asks for values the same way', async () => {
    serve('{{channel_name}} {{part}} {{episode}}', '{{channel_name}} {{part}} {{episode}}');
    const onApply = jest.fn();
    render(<TemplateSelector onTemplateApply={onApply} {...NAMES} />);
    fireEvent.change(await screen.findByTestId('template-variable-episode'), { target: { value: '4' } });
    fireEvent.click(screen.getByTestId('template-variables-confirm'));
    expect(onApply.mock.calls[0][0].titleLocalized).toEqual({ en: 'Noor Channel 4', ar: 'قناة النور 4' });
  });
});
