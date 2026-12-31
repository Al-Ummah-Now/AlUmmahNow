/** Back from a Short returns to the same place in a channel page's Shorts row (wiki AUN-FEED-RANKING §10.4, SH19). */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { VideoShelf } from '../VideoShelf';

jest.mock('@/components/videoCard', () => ({ __esModule: true, default: ({ id }: { id: string }) => <a href="#x">{id}</a> }));
const videos = ['a', 'b', 'c'].map((id) => ({ id, channelId: 'c1' })) as never[];
const row = () => screen.getByRole('list').parentElement!;

it.each([[true, 320], [false, 0]])('shorts=%s: opened again it is at %s', (shorts, left) => {
  window.scrollTo = jest.fn() as never;
  window.history.replaceState(null, '', '/');
  const first = render(<VideoShelf videos={videos} shorts={shorts} />);
  row().scrollLeft = 320;
  fireEvent.click(screen.getByText('c'));
  first.unmount();
  render(<VideoShelf videos={videos} shorts={shorts} />);
  expect(row().scrollLeft).toBe(left);
});
