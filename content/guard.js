// Runs before the page's own scripts. Keystrokes typed inside the Shelf widget must never
// reach the page — otherwise sites like YouTube treat them as player shortcuts
// (space/k = pause, 0-9 = jump to a point in the video, j/l = seek, f = fullscreen, m = mute…).
(function () {
  const HOST_ID = '__shelf_floating__';
  const block = (e) => {
    const host = document.getElementById(HOST_ID);
    if (!host) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (!path.includes(host)) return;
    e.stopImmediatePropagation();             // page handlers never see it; typing itself still works
    if (typeof window.__shelfKey === 'function') window.__shelfKey(e, path);
  };
  ['keydown', 'keyup', 'keypress'].forEach(t => window.addEventListener(t, block, true));
})();
