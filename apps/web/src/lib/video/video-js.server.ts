/**
 * What the server gets in place of Video.js (next.config.ts). The player is created in an effect, so only the browser
 * uses the library, but its 1.8 MB of source was read by every cold server that renders a page with a player.
 * The browser's build has the real one. Anything the server does with this one is a mistake, and says so.
 */
const used = (): never => {
  throw new Error('Video.js runs in the browser only: use it in an effect or an event handler (src/lib/video/video-js.server.ts)');
};

const videojs: unknown = new Proxy(function videojs() {}, { get: used, set: used, has: used, apply: used, construct: used });

export default videojs;
