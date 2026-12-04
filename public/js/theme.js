// Light / dark theme, remembered in this browser. Loaded in <head> so the
// page never flashes the wrong theme. data-key separates staff and parents.
(function () {
    var key = (document.currentScript && document.currentScript.getAttribute('data-key')) || 'rn_theme';
    var root = document.documentElement;
    var t = null;
    try { t = localStorage.getItem(key); } catch (e) {}
    root.setAttribute('data-theme', t === 'dark' ? 'dark' : 'light');
    document.addEventListener('click', function (e) {
        var btn = e.target.closest && e.target.closest('[data-theme-toggle]');
        if (!btn) return;
        var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', next);
        try { localStorage.setItem(key, next); } catch (e2) {}
    });
})();
