require('dotenv').config();
require('express-async-errors');

const express = require('express');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const path = require('path');

const { attachUser, can } = require('./middleware/auth');
const ui = require('./services/ui');

const authRoutes = require('./routes/auth');
const studentRoutes = require('./routes/students');
const applicationRoutes = require('./routes/applications');
const auditRoutes = require('./routes/audit');
const intakeRoutes = require('./routes/intake');
const feeRoutes = require('./routes/fees');
const attendanceRoutes = require('./routes/attendance');
const progressReportRoutes = require('./routes/progress-reports');
const academicSetupRoutes = require('./routes/academic-setup');
const userRoutes = require('./routes/users');
const roleRoutes = require('./routes/roles');
const parentRoutes = require('./routes/parents');
const dashboardRoutes = require('./routes/dashboard');
const reportRoutes = require('./routes/reports');
const parentAuthRoutes = require('./routes/parentAuth');
const parentPortalRoutes = require('./routes/parentPortal');
const { attachParent } = require('./middleware/parentAuth');

const app = express();

// Behind nginx now (TLS terminates there; the app only ever sees
// plain HTTP internally). Without this, req.secure is always false
// regardless of what the visitor's browser actually connected over -
// which would silently re-break the cookie-security fix, since that
// depends on req.secure correctly reflecting reality. `1` trusts
// exactly one hop (the nginx proxy in front of this container), not
// an arbitrary chain of proxies.
app.set('trust proxy', 1);

app.set('view engine', 'ejs');

// JSON that is safe inside a <script> block: escapes the characters
// that could close the script tag or start an HTML comment, so a
// value typed on the public Apply form (a class name, for example)
// can never run as code on a staff page.
app.locals.jsonForScript = (value) => JSON.stringify(value === undefined ? null : value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
app.set('views', path.join(__dirname, 'views'));

app.use(helmet({
    // Keep the default protections (XSS filtering, no-sniff, frame
    // options, etc.) but relax the strict CSP default so the simple
    // inline <style> blocks in the EJS views still render - this is
    // an internal staff tool, not a page that renders untrusted
    // third-party content.
    contentSecurityPolicy: false,
}));
// Styles, scripts, logo and icons. Fingerprinted by start time so a new
// deploy is picked up straight away while browsers still cache between deploys.
app.locals.assetVersion = Date.now().toString(36);
Object.assign(app.locals, ui);
app.use('/static', express.static(path.join(__dirname, '../public'), { maxAge: '30d', index: false }));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, '../public/favicon.ico'), { maxAge: '30d' }));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(cookieParser());
app.use(attachUser);
app.use(attachParent);
app.use((req, res, next) => {
    // Every EJS view can reference `user` without each route needing
    // to pass it explicitly - this is what the sidebar nav uses to
    // decide whether to show the Admin-only links.
    res.locals.user = req.user;
    res.locals.parent = req.parent;
    res.locals.can = (...permissions) => can(req.user, ...permissions);
    // Same idea for sidebar highlighting - derived once from the URL
    // instead of every route remembering to pass it.
    if (req.path.startsWith('/fees/structures')) {
        res.locals.activeNav = 'fee-structures';
    } else {
        res.locals.activeNav = req.path.split('/')[1] || '';
    }
    next();
});

// Public intake API - server-to-server only, protected by API key,
// not by the staff login session used everywhere else.
app.use('/api', intakeRoutes);

// Staff-facing screens - each of these route files enforces its own
// login/role requirement internally.
app.use('/', authRoutes);
app.use('/students', studentRoutes);
app.use('/applications', applicationRoutes);
app.use('/audit', auditRoutes);
app.use('/fees', feeRoutes);
app.use('/attendance', attendanceRoutes);
app.use('/progress-reports', progressReportRoutes);
app.use('/academic-setup', academicSetupRoutes);
app.use('/users', userRoutes);
app.use('/roles', roleRoutes);
app.use('/parents', parentRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/reports', reportRoutes);
// Makes every parent-portal route and view aware of its own mount
// point instead of every redirect and link hardcoding "/parent" -
// req.baseUrl is however Express actually reached this router, so if
// the mount point ever changes (a different subdomain/rewrite scheme
// in front of it, for example), nothing here needs to change either.
app.use('/parent', (req, res, next) => {
    res.locals.basePath = req.baseUrl;
    next();
});
app.use('/parent', parentAuthRoutes);
app.use('/parent', parentPortalRoutes);

app.get('/', (req, res) => {
    res.redirect(req.user ? '/dashboard' : '/login');
});

// Centralised error handler - anything thrown in an async route
// handler lands here (via express-async-errors) instead of crashing
// the process or hanging the request.
app.use((err, req, res, next) => {
    // A malformed id in the address (not a valid UUID) is a page that does not exist.
    if (err && err.code === '22P02') {
        return res.status(404).render('error', { message: 'That page could not be found.' });
    }
    console.error(err);
    if (res.headersSent) {
        return next(err);
    }
    res.status(500).render('error', {
        message: process.env.NODE_ENV === 'production'
            ? 'Something went wrong. Please try again.'
            : err.message,
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Royal Nest SMS listening on port ${PORT}`);
});

module.exports = app;
