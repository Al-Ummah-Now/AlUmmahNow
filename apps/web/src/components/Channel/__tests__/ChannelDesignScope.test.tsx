/**
 * Soft navigation into and out of a channel with a design (wiki AUN-CHANNEL-DESIGN §6): the channel's
 * theme and single mode prevail while shown, next-themes can't take the mode back, and leaving
 * restores the viewer's theme and mode without changing their stored choice.
 */
import React from 'react';
import { render } from '@testing-library/react';
import { ChannelDesignScope } from '../ChannelDesignScope';

const html = document.documentElement;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function scope(props: Partial<React.ComponentProps<typeof ChannelDesignScope>> = {}) {
  return (
    <ChannelDesignScope themeId="nahas" forcedMode="dark" css="" accent backdrop="" themeCss={null} {...props}>
      <p>channel</p>
    </ChannelDesignScope>
  );
}

beforeEach(() => {
  html.className = 'light';
  html.dataset.theme = 'fawanees';
  for (const key of ['siteTheme', 'viewerMode', 'channelMode']) delete html.dataset[key];
  html.removeAttribute('data-channel-accent');
  html.removeAttribute('data-channel-backdrop');
  window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
});

it('shows the channel theme and mode, and restores the viewer theme and mode on the way out', () => {
  const view = render(scope());
  expect(html.dataset.theme).toBe('nahas');
  expect(html.classList.contains('dark')).toBe(true);
  expect(html.dataset.channelMode).toBe('dark');
  expect(html.hasAttribute('data-channel-accent')).toBe(true);
  expect(html.hasAttribute('data-channel-backdrop')).toBe(true);
  view.unmount();
  expect(html.dataset.theme).toBe('fawanees');
  expect(html.classList.contains('light')).toBe(true);
  expect(html.classList.contains('dark')).toBe(false);
  expect(html.dataset.channelMode).toBeUndefined();
  expect(html.hasAttribute('data-channel-accent')).toBe(false);
  expect(html.hasAttribute('data-channel-backdrop')).toBe(false);
});

it('keeps the forced mode when next-themes re-applies the viewer one, and restores the latest viewer mode', async () => {
  const view = render(scope({ forcedMode: 'light' }));
  html.className = 'dark';
  await flush();
  expect(html.classList.contains('light')).toBe(true);
  expect(html.classList.contains('dark')).toBe(false);
  view.unmount();
  expect(html.classList.contains('dark')).toBe(true);
});

it('with both modes the viewer mode stays theirs', () => {
  html.className = 'dark';
  const view = render(scope({ forcedMode: null, backdrop: null, accent: false }));
  expect(html.classList.contains('dark')).toBe(true);
  expect(html.dataset.channelMode).toBe('both');
  expect(html.hasAttribute('data-channel-accent')).toBe(false);
  view.unmount();
  expect(html.classList.contains('dark')).toBe(true);
});

it('after a hard load the site theme comes from the root layout', () => {
  html.dataset.siteTheme = 'zujaj';
  html.dataset.theme = 'nahas';
  render(scope()).unmount();
  expect(html.dataset.theme).toBe('zujaj');
});

it('renders the content in the design scope, the backdrop and the styles', () => {
  const { container } = render(scope({ css: 'html{}', themeCss: "html[data-theme='eid']{}", themeId: 'eid' }));
  expect(container.querySelector('[data-channel-design]')?.textContent).toBe('channel');
  expect(container.querySelector('.theme-bg.channel-backdrop')).not.toBeNull();
  expect(container.querySelector('style[data-channel-theme="eid"]')).not.toBeNull();
  expect(container.querySelector('style[data-channel-design-style]')).not.toBeNull();
});
