/**
 * Global event listener allowlist (Story 1.2, AC 1).
 *
 * Listeners registered directly on `window` or `document` see every event on the
 * page, which makes them the classic hook for keyloggers, clipboard sniffers and
 * injected tracking code. Only the event types below may be registered on those
 * two global targets; everything else is rejected by EventListenerValidator.
 *
 * The list was built from an audit of every `window/document.addEventListener`
 * call in apps/web/src (video player, modals, focus traps, multi-account routing)
 * plus the listeners registered by our runtime dependencies (React, Next.js
 * router, Radix UI, Video.js / VHS, TanStack Query, web-vitals). See
 * docs/security/event-listener-audit.md for the per-listener inventory.
 */

/**
 * Every native event React 19 delegates to its root container (react-dom
 * `allNativeEvents`, minus types already listed in the allowlist below).
 */
export const REACT_DELEGATED_EVENTS: ReadonlyArray<string> = [
  // Forms and text entry (onChange/onInput/onBeforeInput/onSubmit/onReset/onInvalid/onSelect)
  'input', 'beforeinput', 'textInput', 'compositionstart', 'compositionupdate', 'compositionend',
  'keypress', 'submit', 'reset', 'invalid', 'select',
  // Pointer and mouse
  'auxclick', 'dblclick', 'mouseover', 'mouseout', 'pointerover', 'pointerout',
  'gotpointercapture', 'lostpointercapture', 'drag', 'dragexit', 'scrollend',
  // Dialog / popover / details
  'beforetoggle', 'toggle', 'cancel', 'close',
  // Media elements (Video.js and <video> props)
  'abort', 'canplay', 'canplaythrough', 'durationchange', 'emptied', 'encrypted', 'ended',
  'loadeddata', 'loadedmetadata', 'loadstart', 'pause', 'play', 'playing', 'progress',
  'ratechange', 'seeked', 'seeking', 'stalled', 'suspend', 'timeupdate', 'volumechange', 'waiting',
  // Animations and transitions
  'animationstart', 'animationiteration', 'transitionrun', 'transitionstart', 'transitioncancel',
];

/** Event types that first-party code and vetted libraries register globally. */
/**
 * Event types React DOM listens to on its root container. The Next.js App
 * Router hydrates the whole document, so that root container IS `document`:
 * blocking any of these silently breaks the matching React props everywhere
 * (e.g. `input` -> onChange of every text field, `submit` -> form onSubmit,
 * `mouseover`/`mouseout` -> onMouseEnter/Leave, media events -> onPlay...).
 * Mirrors react-dom's registered native events (simpleEventPluginEvents,
 * media events, enter/leave, change/select/beforeinput/composition plugins).
 */
export const REACT_ROOT_EVENT_TYPES: ReadonlyArray<string> = [
  'abort', 'auxclick', 'beforetoggle', 'cancel', 'canplay', 'canplaythrough', 'click', 'close',
  'contextmenu', 'copy', 'cut', 'drag', 'dragend', 'dragenter', 'dragexit', 'dragleave', 'dragover',
  'dragstart', 'drop', 'durationchange', 'emptied', 'encrypted', 'ended', 'error', 'fullscreenchange',
  'fullscreenerror', 'gotpointercapture', 'input', 'invalid', 'keydown', 'keypress', 'keyup', 'load',
  'loadeddata', 'loadedmetadata', 'loadstart', 'lostpointercapture', 'mousedown', 'mousemove',
  'mouseout', 'mouseover', 'mouseup', 'paste', 'pause', 'play', 'playing', 'pointercancel',
  'pointerdown', 'pointermove', 'pointerout', 'pointerover', 'pointerup', 'progress', 'ratechange',
  'reset', 'resize', 'seeked', 'seeking', 'stalled', 'submit', 'suspend', 'timeupdate', 'touchcancel',
  'touchend', 'touchstart', 'volumechange', 'scroll', 'scrollend', 'toggle', 'touchmove', 'waiting',
  'wheel', 'animationend', 'animationcancel', 'animationiteration', 'animationstart', 'dblclick', 'focusin', 'focusout',
  'transitionrun', 'transitionstart', 'transitioncancel', 'transitionend', 'change', 'selectionchange',
  'compositionend', 'compositionstart', 'compositionupdate', 'textInput', 'beforeinput', 'select',
];

export const GLOBAL_EVENT_ALLOWLIST: ReadonlySet<string> = new Set([
  ...REACT_ROOT_EVENT_TYPES,
  // Keyboard: player shortcuts, modal Escape handling, focus traps, Radix menus
  'keydown',
  'keyup',
  // Pointer / mouse / touch: Radix dismissable layers, drag-and-drop, sliders
  'pointerdown',
  'pointerup',
  'pointermove',
  'pointercancel',
  'mousedown',
  'mouseup',
  'mousemove',
  'click',
  'contextmenu',
  'touchstart',
  'touchend',
  'touchmove',
  'touchcancel',
  'wheel',
  // Focus management: focus traps, Radix FocusScope
  'focus',
  'blur',
  'focusin',
  'focusout',
  // Layout / viewport
  'resize',
  'scroll',
  'orientationchange',
  // Qibla compass (lib/islamic/compass.ts): the phone's heading
  'deviceorientation',
  'deviceorientationabsolute',
  // Navigation: Next.js router, multi-account session switching
  'popstate',
  'hashchange',
  'session-login',
  'session-updated',
  // Comment timestamps seek the watch-page player (lib/video/comment-timestamps.ts)
  'aun:player-seek',
  // Accepting or declining a channel invitation refreshes the account menu's count (lib/channels/invites-count.ts)
  'aun:channel-invites-changed',
  // A channel moved or a role changed: the account provider reloads the channel list (lib/notifications/channel-access.ts)
  'aun:channel-access-changed',
  // The list of unfinished uploads kept in this browser changed (lib/upload/resume-store.ts)
  'aun:remembered-uploads',
  // The unread count changed (lib/notifications/render.ts), the account menu opens (lib/navigation/account-menu-events.ts),
  // the identity tour starts (lib/help/tour-events.ts)
  'aun:notifications-unread',
  'aun:account-menu',
  'aun:identity-tour',
  // The build update bar asks the navigation guard about unsaved changes before reloading.
  'aun:reload-request',
  // Radix DismissableLayer re-renders open layers through this document event;
  // without it a dialog's content keeps pointer-events: none (dialogs can't be clicked)
  'dismissableLayer.update',
  // Page lifecycle: analytics flush, web-vitals, TanStack Query focus refetch
  'visibilitychange',
  'prerenderingchange',
  // video.js listens for its own 'dispose' on every element it watches, the document included
  'dispose',
  'pagehide',
  'pageshow',
  // No 'beforeunload': the app never shows browser prompts; flushes use pagehide. Next.js's own two listeners are
  // known by their source instead (KNOWN_UNLISTED_LISTENERS)
  'unload',
  'load',
  'DOMContentLoaded',
  'readystatechange',
  'online',
  'offline',
  // Fullscreen / Picture-in-Picture (Video.js)
  'fullscreenchange',
  'webkitfullscreenchange',
  'fullscreenerror',
  'webkitfullscreenerror',
  'mozfullscreenchange',
  'MSFullscreenChange',
  'mozfullscreenerror',
  'MSFullscreenError',
  'webkitvisibilitychange',
  'enterpictureinpicture',
  'leavepictureinpicture',
  // Media queries / theme
  'change',
  // Cross-tab storage sync and error reporting
  'storage',
  'error',
  'unhandledrejection',
  // CSP violation reporting (SecurityEventLogger)
  'securitypolicyviolation',
  // Cross-document messaging: allowed only with origin validation (see createOriginCheckedHandler)
  'message',
  // Form input: React delegates onChange/onSubmit/IME handling to listeners on the
  // root container, which is `document` under the Next.js App Router. If the
  // validator installs before hydration (chunk order, dev builds) and these are
  // missing, controlled inputs silently stop updating (Arabic IMEs need composition*).
  'input',
  'beforeinput',
  'compositionstart',
  'compositionupdate',
  'compositionend',
  'submit',
  'reset',
  'select',
  'invalid',
  // Selection / clipboard used by text inputs and copy-link buttons
  'selectionchange',
  'copy',
  'paste',
  'cut',
  // Drag and drop (upload areas, playlist reordering)
  'dragstart',
  'dragover',
  'dragenter',
  'dragleave',
  'drop',
  'dragend',
  // Animation / transitions (Radix presence)
  'animationend',
  'animationcancel',
  'transitionend',
  // React root event delegation. Next.js hydrates the whole `document`, so React
  // registers one listener per supported event on it. When this chunk evaluates
  // before hydration (timing-dependent; reproducible on Mobile Safari), any type
  // missing here silently breaks the matching React prop app-wide: e.g. without
  // `input`, controlled inputs never fire onChange. Listener sources are still
  // checked against BLOCKED_HANDLER_PATTERNS.
  ...REACT_DELEGATED_EVENTS,
]);

/**
 * Patterns in a listener's source that indicate code injection rather than UI
 * behaviour. A global listener whose handler matches any of these is blocked.
 * They are deliberately narrow: legitimate handlers in this codebase and its
 * dependencies never construct code from strings or rewrite the document.
 */
export const BLOCKED_HANDLER_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: 'eval', pattern: /\beval\s*\(/ },
  { id: 'function-constructor', pattern: /\bnew\s+Function\s*\(/ },
  { id: 'document-write', pattern: /\bdocument\.write(ln)?\s*\(/ },
  { id: 'javascript-url', pattern: /javascript:/i },
  { id: 'string-timer', pattern: /\bset(Timeout|Interval)\s*\(\s*['"`]/ },
];

/**
 * Patterns that are suspicious but have legitimate uses (e.g. reading a language
 * cookie). Matching handlers are allowed but reported to the security log.
 */
export const SUSPICIOUS_HANDLER_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: 'cookie-access', pattern: /\bdocument\.cookie\b/ },
  { id: 'inner-html-write', pattern: /\.(inner|outer)HTML\s*=(?!=)/ },
  { id: 'beacon-exfiltration', pattern: /\bnavigator\.sendBeacon\s*\(/ },
];

/** Named to recognise Next.js's own listeners; our code must not listen to it */
// eslint-disable-next-line no-restricted-syntax -- registers nothing
export const BEFORE_UNLOAD = 'beforeunload';

/**
 * Listeners on a type outside the allowlist that we ship on purpose, so they are not reported. Each pattern is the
 * whole source as the production build writes it, so a listener that does anything more does not match. The type stays
 * off the allowlist: every other listener on it is reported.
 *
 * Both are ours, from patches/next@16.4.6.patch (render-tree.js); known-listeners.test.ts builds that file and fails
 * when the patch and these patterns part.
 */
export const KNOWN_UNLISTED_LISTENERS: ReadonlyArray<{ type: string; source: RegExp }> = [
  // `leave`: gives up a refresh on its way when the page is left
  { type: BEFORE_UNLOAD, source: /^\(\)=>[\w$]+\.abort\(\)$/ },
  // `startLeaving`: notes when the browser began to leave the page
  {
    type: BEFORE_UNLOAD,
    source: /^function(?: [\w$]+)?\(\)\{([\w$]+)=performance\.now\(\),setTimeout\(\(\)=>\{null!==\1&&\(\1=performance\.now\(\)\)\}\)\}$/,
  },
];
