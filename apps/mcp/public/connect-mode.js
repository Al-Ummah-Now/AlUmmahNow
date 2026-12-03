// Light/dark for the /connect pages (owner rule 2026-11-13: no "System" option): the first visit follows
// the device, the Light/Dark button's choice is remembered on this device. Runs before the first paint.
// The button is the shared control (packages/fanous-tokens/nav/mode-toggle.js): one icon button named for
// the mode it switches to. Also picks this load's lantern street tile (fanous-street.js STREET_VARIANT_SCRIPT).
(function () {
  var KEY = 'aun_connect_mode';
  var root = document.documentElement;
  try { root.setAttribute('data-fanous-street-variant', String(window.__AUN_STREET_VARIANT__ || 1 + Math.floor(Math.random() * 4))); } catch (e) { /* the first tile */ }
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) { saved = null; }
  var dark = saved ? saved === 'dark' : !!(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  function set(mode) {
    root.classList.toggle('dark', mode === 'dark');
    root.setAttribute('data-mode', mode);
  }
  set(dark ? 'dark' : 'light');
  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('mode-toggle');
    if (!btn) return;
    function name() {
      var label = root.classList.contains('dark') ? btn.getAttribute('data-label-light') : btn.getAttribute('data-label-dark');
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
    }
    name();
    btn.hidden = false;
    btn.addEventListener('click', function () {
      var next = root.classList.contains('dark') ? 'light' : 'dark';
      set(next);
      name();
      try { localStorage.setItem(KEY, next); } catch (e) { /* private mode: the choice lasts this page */ }
    });
  });
})();
