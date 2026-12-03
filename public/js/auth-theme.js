// Parent sign-in pages: light / dark theme, remembered in this browser.
(function () {
    var KEY = 'rn_parent_theme';
    function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
    function apply(t) { var el = document.getElementById('auth'); if (el) el.setAttribute('data-theme', t); }
    document.addEventListener('DOMContentLoaded', function () {
        apply(saved() === 'dark' ? 'dark' : 'light');
        document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var el = document.getElementById('auth');
                var next = el.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
                apply(next);
                try { localStorage.setItem(KEY, next); } catch (e) {}
            });
        });
    });
})();
