/**
 * The caption on screen follows the time after a seek, whoever looks at the active cues first (patches/video.js@*.patch).
 * Video.js works out the change while `activeCues` is read, so any reader used it up before the track told the display.
 */
import videojs from 'video.js';

type Track = EventTarget & {
  mode: string;
  readonly activeCues: ArrayLike<{ text: string }>;
  addCue(cue: { startTime: number; endTime: number; text: string }): void;
};
interface Tech { trigger(type: string): void; currentTime(): number; isReady_: boolean }

describe('captions after a seek', () => {
  // jsdom has no media
  beforeAll(() => { jest.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined); });
  afterAll(() => jest.restoreAllMocks());
  let now = 5;
  let track: Track;
  let tech: Tech;
  let told: string[];
  let player: ReturnType<typeof videojs> & { addTextTrack(kind: string, label?: string, language?: string): unknown };

  beforeEach(async () => {
    now = 5;
    told = [];
    const el = document.createElement('video');
    document.body.appendChild(el);
    player = videojs(el, { html5: { nativeTextTracks: false }, textTrackDisplay: false }) as typeof player;
    await new Promise<void>((done) => { player.ready(() => done()); });
    tech = (player as unknown as { tech(safe: boolean): Tech }).tech(true);
    tech.currentTime = () => now;
    track = player.addTextTrack('captions', 'English', 'en') as Track;
    track.addCue({ startTime: 0, endTime: 40, text: 'Patience' });
    track.addCue({ startTime: 40, endTime: 90, text: 'Giving thanks' });
    track.mode = 'showing';
    tech.trigger('timeupdate');
    track.addEventListener('cuechange', () => told.push(track.activeCues[0]?.text ?? 'none'));
  });
  afterEach(() => player.dispose());

  it('tells the new cue', () => {
    now = 45;
    tech.trigger('timeupdate');
    tech.trigger('timeupdate');
    expect(told).toEqual(['Giving thanks']);
  });

  it('tells it, once, when something else read the active cues first', () => {
    now = 45;
    expect(track.activeCues[0]?.text).toBe('Giving thanks');
    expect(track.activeCues[0]?.text).toBe('Giving thanks');
    tech.trigger('timeupdate');
    tech.trigger('timeupdate');
    expect(told).toEqual(['Giving thanks']);
  });

  it('tells it when a hidden track changes at the same time and its listener looks at the captions', () => {
    // As in the player: the HLS segment track is told first, and useQuranCaptionCredit then reads the caption
    const hidden = player.addTextTrack('metadata', 'segments') as Track;
    hidden.addCue({ startTime: 0, endTime: 40, text: 'segment 1' });
    hidden.addCue({ startTime: 40, endTime: 90, text: 'segment 2' });
    hidden.mode = 'hidden';
    hidden.addEventListener('cuechange', () => void track.activeCues);
    // Starts the caption's own tracking after the hidden track's
    track.mode = 'disabled';
    track.mode = 'showing';
    now = 45;
    tech.trigger('timeupdate');
    expect(told).toEqual(['Giving thanks']);
  });

  it('tells a change that comes while a listener is told of another', () => {
    track.addEventListener('cuechange', () => {
      if (now !== 45) return;
      now = 95;
      void track.activeCues;
    });
    now = 45;
    tech.trigger('timeupdate');
    tech.trigger('timeupdate');
    expect(told).toEqual(['Giving thanks', 'none']);
  });
});
