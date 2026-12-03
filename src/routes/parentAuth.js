const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { logAction } = require('../services/audit');
const { sendPasswordResetEmail } = require('../services/email');

const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET;
const MAX_FAILED_ATTEMPTS = 3;
const SESSION_HOURS = 8;
const REMEMBER_ME_DAYS = 30;

router.get('/login', (req, res) => {
    res.render('parent/login', { error: null });
});

router.post('/login', async (req, res) => {
    const { email, password, remember_me } = req.body;
    if (!email || !password) {
        return res.status(400).render('parent/login', { error: 'Email and password are required.' });
    }

    const parent = (await pool.query(
        'SELECT * FROM parents WHERE email = $1 AND is_active = TRUE', [email.toLowerCase().trim()]
    )).rows[0];

    const genericError = 'Incorrect email or password.';

    if (!parent) {
        return res.status(401).render('parent/login', { error: genericError });
    }
    if (parent.locked_at) {
        return res.status(403).render('parent/login', { error: 'This account is locked after too many failed attempts. Contact the school office to have it unlocked.' });
    }
    if (!parent.password_hash) {
        return res.status(403).render('parent/login', { error: 'This account has not been set up yet. Check your email for a "set your password" link, or contact the school office.' });
    }

    const passwordMatches = await bcrypt.compare(password, parent.password_hash);
    if (!passwordMatches) {
        const attempts = parent.failed_login_attempts + 1;
        if (attempts >= MAX_FAILED_ATTEMPTS) {
            await pool.query('UPDATE parents SET failed_login_attempts = $1, locked_at = now() WHERE id = $2', [attempts, parent.id]);
            return res.status(403).render('parent/login', { error: 'This account is now locked after too many failed attempts. Contact the school office to have it unlocked.' });
        }
        await pool.query('UPDATE parents SET failed_login_attempts = $1 WHERE id = $2', [attempts, parent.id]);
        return res.status(401).render('parent/login', { error: genericError });
    }

    if (parent.failed_login_attempts > 0) {
        await pool.query('UPDATE parents SET failed_login_attempts = 0 WHERE id = $1', [parent.id]);
    }

    const expiresIn = remember_me ? `${REMEMBER_ME_DAYS}d` : `${SESSION_HOURS}h`;
    const maxAge = remember_me ? REMEMBER_ME_DAYS * 24 * 60 * 60 * 1000 : SESSION_HOURS * 60 * 60 * 1000;

    const token = jwt.sign({ typ: 'parent', id: parent.id, email: parent.email }, JWT_SECRET, { expiresIn });
    res.cookie('royalnest_parent_session', token, {
        httpOnly: true,
        // See the matching note in routes/auth.js - tied to the actual
        // request's protocol, not NODE_ENV, so it doesn't silently
        // break login on a server reached over plain HTTP.
        secure: req.secure,
        sameSite: 'strict',
        maxAge,
    });

    req.parent = { id: parent.id, full_name: parent.full_name };
    await logAction({ user: null, ip: req.ip }, 'login', 'parent', parent.id, parent.full_name);

    res.redirect(req.baseUrl + '/dashboard');
});

router.post('/logout', (req, res) => {
    res.clearCookie('royalnest_parent_session');
    res.redirect(req.baseUrl + '/login');
});

// ---------- Forgot password (also used as the initial "set up your account" link) ----------
router.get('/forgot-password', (req, res) => {
    res.render('parent/forgot-password', { error: null, sent: false });
});

router.post('/forgot-password', async (req, res) => {
    const { email } = req.body;
    if (!email) {
        return res.status(400).render('parent/forgot-password', { error: 'Enter your email address.', sent: false });
    }

    const parent = (await pool.query(
        'SELECT * FROM parents WHERE email = $1 AND is_active = TRUE', [email.toLowerCase().trim()]
    )).rows[0];

    // Same response either way - never reveals whether an email address has an account.
    if (parent) {
        const crypto = require('crypto');
        // Reuse an existing, still-valid token instead of always
        // minting a new one - see the matching, more detailed note in
        // routes/auth.js. Without this, requesting a link twice (or
        // an admin's "Send Portal Invite" followed by the parent's
        // own forgot-password) silently breaks whichever email went
        // out first.
        let token = parent.reset_token;
        const stillValid = parent.reset_token && parent.reset_token_expires && new Date(parent.reset_token_expires) > new Date();
        if (!stillValid) {
            token = crypto.randomBytes(32).toString('hex');
            const expires = new Date(Date.now() + 60 * 60 * 1000);
            await pool.query('UPDATE parents SET reset_token = $1, reset_token_expires = $2 WHERE id = $3', [token, expires, parent.id]);
        }

        const resetUrl = `${req.protocol}://${req.get('host')}${req.baseUrl}/set-password/${token}`;
        try {
            await sendPasswordResetEmail(parent.email, resetUrl);
        } catch (err) {
            // Already logged in full detail inside sendPasswordResetEmail.
            // Not re-thrown - see the matching note in routes/auth.js.
        }
    }

    res.render('parent/forgot-password', { error: null, sent: true });
});

router.get('/set-password/:token', async (req, res) => {
    const token = (req.params.token || '').trim();
    const parent = (await pool.query(
        'SELECT * FROM parents WHERE reset_token = $1 AND reset_token_expires > now()', [token]
    )).rows[0];
    if (!parent) {
        const anyMatch = (await pool.query('SELECT email, reset_token_expires FROM parents WHERE reset_token = $1', [token])).rows[0];
        if (anyMatch) {
            console.log(`[parent/set-password] Token matched ${anyMatch.email} but expired at ${anyMatch.reset_token_expires} (server time now: ${new Date().toISOString()}).`);
        } else {
            console.log(`[parent/set-password] No parent has this token at all (length received: ${token.length}). Likely an old/already-used link, or a later request overwrote it first.`);
        }
        return res.render('parent/set-password', { error: 'This link is invalid or has expired. Request a new one.', token: null });
    }
    res.render('parent/set-password', { error: null, token });
});

router.post('/set-password/:token', async (req, res) => {
    const { password, password_confirm } = req.body;
    const token = (req.params.token || '').trim();

    const parent = (await pool.query(
        'SELECT * FROM parents WHERE reset_token = $1 AND reset_token_expires > now()', [token]
    )).rows[0];
    if (!parent) {
        return res.render('parent/set-password', { error: 'This link is invalid or has expired. Request a new one.', token: null });
    }
    if (!password || password.length < 10) {
        return res.render('parent/set-password', { error: 'Password must be at least 10 characters.', token });
    }
    if (password !== password_confirm) {
        return res.render('parent/set-password', { error: 'Passwords do not match.', token });
    }

    const hash = await bcrypt.hash(password, 12);
    await pool.query(
        `UPDATE parents SET password_hash = $1, reset_token = NULL, reset_token_expires = NULL,
             failed_login_attempts = 0, locked_at = NULL, updated_at = now()
         WHERE id = $2`,
        [hash, parent.id]
    );
    await logAction({ user: null, ip: req.ip }, 'update', 'parent', parent.id, parent.full_name, {
        password: { before: '(hidden)', after: '(set via emailed link)' },
    });

    res.redirect(req.baseUrl + '/login');
});

module.exports = router;
