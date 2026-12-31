/**
 * What the Shorts player shows next (wiki AUN-FEED-RANKING §10.4, SH21-SH23): the rest of the channel's Shorts when it
 * was opened from a channel, then the public list. Pages are read ahead, two Shorts before the end. No React here.
 */
import type { VideoObject } from '@al-ummah/shared-types';
import { parseShorts, type ShortsPage } from '@/lib/home/shorts';

export type QueueShort = Pick<VideoObject, 'id'> & Partial<VideoObject>;

export const FEED_PAGE = 5;
const READ_AHEAD = 2;
/** Pages read for one move past Shorts of blocked channels; the next move goes on from there */
const MAX_PAGES = 5;
/** Pages read to find the Short a channel's list was opened at: 2,000 Shorts of 20 a page */
const MAX_SEEK_PAGES = 100;

type ReadPage = (after: string | undefined) => Promise<ShortsPage | null>;

/** The public list, read by the browser (no account in it: the caller leaves out what the viewer blocked) */
export function feedReader(api: string, fetcher: typeof fetch = fetch): ReadPage {
  return async (after) => {
    const query = new URLSearchParams({ ...(after ? { after } : {}), limit: String(FEED_PAGE) });
    const res = await fetcher(`${api.replace(/\/$/, '')}/api/v1/shorts?${query}`, { credentials: 'omit' });
    return res.ok ? parseShorts(await res.json()) : null;
  };
}

export class ShortsQueue {
  private items: QueueShort[] = [];
  /** The channel's own, and the Short its list was opened at */
  private readonly own = new Set<string>();
  private cursor: string | undefined;
  private inChannel: boolean;
  private done = false;
  private reading: Promise<void> | null = null;

  constructor(private readonly start: string, private readonly feed: ReadPage, private readonly channel?: ReadPage) {
    this.inChannel = !!channel;
    if (channel) this.own.add(start);
    else {
      this.items = [{ id: start }];
      this.cursor = start;
    }
  }

  has(id: string): boolean {
    return id === this.start || this.items.some((item) => item.id === id);
  }

  /** Whether `id` is one of the channel's list (never without a channel) */
  inOwnList(id: string): boolean {
    return this.own.has(id);
  }

  /** The Short after `id` as far as the list is read; undefined when there is none yet */
  peek(id: string, hidden: (item: QueueShort) => boolean): QueueShort | undefined {
    const at = this.items.findIndex((item) => item.id === id);
    return at < 0 ? undefined : this.items.slice(at + 1).find((item) => !hidden(item));
  }

  /**
   * The Short after `id`, reading on when needed. Null only where the server says the list ends; undefined when the pages read
   * held nothing to show: asked again, it goes on from there. Rejects when the list cannot be read.
   */
  async next(id: string, hidden: (item: QueueShort) => boolean): Promise<QueueShort | null | undefined> {
    for (let page = 0, seek = 0; ;) {
      const found = this.peek(id, hidden);
      if (found) return found;
      if (this.done) return null;
      if (this.items.some((item) => item.id === id) ? page++ >= MAX_PAGES : seek++ >= MAX_SEEK_PAGES) return undefined;
      await this.read();
    }
  }

  /** Reads the next page when `id` is near the end of what is read */
  async readAhead(id: string): Promise<void> {
    const at = this.items.findIndex((item) => item.id === id);
    if (!this.done && this.items.length - 1 - at <= READ_AHEAD) await this.read();
  }

  private read(): Promise<void> {
    this.reading ??= this.readPage().finally(() => { this.reading = null; });
    return this.reading;
  }

  private async readPage(): Promise<void> {
    if (this.inChannel) {
      const page = await this.channel!(this.cursor);
      if (page) {
        page.data.forEach((item) => this.own.add(item.id));
        this.add(page);
      }
      if (!page?.cursor) {
        // The channel's list is over (or cannot be read): the public list from the newest, without repeats
        this.inChannel = false;
        this.cursor = undefined;
        if (!this.items.some((item) => item.id === this.start)) this.items.unshift({ id: this.start });
      }
      return;
    }
    const page = await this.feed(this.cursor);
    if (!page) throw new Error('shorts unavailable');
    this.add(page);
    // The API starts again from the newest after a Short that is not listed: `next` ends the list, never a repeat
    if (!page.cursor) this.done = true;
  }

  private add(page: ShortsPage): void {
    const known = new Set(this.items.map((item) => item.id));
    this.items.push(...page.data.filter((item) => !known.has(item.id)));
    this.cursor = page.cursor ?? this.cursor;
  }
}
