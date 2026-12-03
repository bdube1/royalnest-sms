// Royal Nest portals: phone menu and show/hide password.
(function () {
    // ----- Phone menu -----
    var body = document.body;
    document.querySelectorAll('[data-nav-toggle]').forEach(function (btn) {
        btn.addEventListener('click', function () { body.classList.toggle('nav-open'); });
    });
    var backdrop = document.querySelector('.sidebar-backdrop');
    if (backdrop) backdrop.addEventListener('click', function () { body.classList.remove('nav-open'); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') body.classList.remove('nav-open'); });

    // ----- Sign-in greeting by the visitor's time of day -----
    document.querySelectorAll('[data-greet]').forEach(function (el) {
        var h = new Date().getHours();
        el.textContent = h < 12 ? 'Good Morning' : (h < 17 ? 'Good Afternoon' : 'Good Evening');
    });

    // ----- Collapsible menu groups: one open at a time -----
    var groups = document.querySelectorAll('.sidebar .group');
    groups.forEach(function (g) {
        var btn = g.querySelector('.group-btn');
        btn.addEventListener('click', function () {
            var opening = !g.classList.contains('open');
            groups.forEach(function (o) { o.classList.remove('open'); o.querySelector('.group-btn').setAttribute('aria-expanded', 'false'); });
            if (opening) { g.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); }
        });
    });

    // ----- User menu: close when clicking elsewhere -----
    document.addEventListener('click', function (e) {
        document.querySelectorAll('details.user-menu[open]').forEach(function (d) { if (!d.contains(e.target)) d.removeAttribute('open'); });
    });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') document.querySelectorAll('details.user-menu[open]').forEach(function (d) { d.removeAttribute('open'); });
    });

    // ----- Show / hide password -----
    // Two fixed-type inputs kept in sync (one password, one text) rather than
    // switching one input's type at runtime: switching was found to render the
    // field illegibly in some browsers.
    document.querySelectorAll('.password-toggle').forEach(function (btn) {
        btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        var realInput = document.getElementById(btn.dataset.target);
        var shadowInput = document.getElementById(btn.dataset.target + '_shadow');
        if (!realInput || !shadowInput) return;
        realInput.addEventListener('input', function () { shadowInput.value = realInput.value; });
        shadowInput.addEventListener('input', function () { realInput.value = shadowInput.value; });
        btn.addEventListener('click', function () {
            var showing = shadowInput.style.display !== 'none';
            if (showing) {
                shadowInput.style.display = 'none'; realInput.style.display = ''; realInput.focus();
            } else {
                shadowInput.value = realInput.value; realInput.style.display = 'none'; shadowInput.style.display = ''; shadowInput.focus();
            }
            btn.querySelector('.eye-open').style.display = showing ? '' : 'none';
            btn.querySelector('.eye-closed').style.display = showing ? 'none' : '';
            btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
        });
    });

    // ----- Confirm before destructive actions -----
    document.querySelectorAll('form[data-confirm]').forEach(function (form) {
        form.addEventListener('submit', function (e) { if (!window.confirm(form.dataset.confirm)) e.preventDefault(); });
    });
})();
