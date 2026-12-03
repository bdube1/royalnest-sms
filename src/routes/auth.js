const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../db/pool');
const { logAction } = require('../services/audit');
const { sendPasswordResetEmail } = require('../services/email');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('JWT_SECRET environment variable is required and must not be empty.');
}

const MAX_FAILED_ATTEMPTS = 3;
const SESSION_HOURS = 8;
const REMEMBER_ME_DAYS = 30;

router.get('/login', (req, res) => {
    res.render('login', { error: null });
});

router.post('/login', async (req, res) => {
    const { email, password, remember_me } = req.body;

    if (!email || !password) {
        return res.status(400).render('login', { error: 'Email and password are required.' });
    }

    const result = await pool.query(
        'SELECT * FROM users WHERE email = $1 AND is_active = TRUE',
        [email.toLowerCase().trim()]
    );
    const user = result.rows[0];

    // Deliberately identical error for "no such user" and "wrong
    // password" - never reveal which one it was, so an attacker can't
    // use the login form to discover which email addresses have accounts.
    const genericError = 'Incorrect email or password.';

    if (!user) {
        return res.status(401).render('login', { error: genericError });
    }

    if (user.locked_at) {
        return res.status(403).render('login', { error: 'This account is locked after too many failed attempts. Ask an administrator to unlock it.' });
    }

    const passwordMatches = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatches) {
        const attempts = user.failed_login_attempts + 1;
        if (attempts >= MAX_FAILED_ATTEMPTS) {
            await pool.query('UPDATE users SET failed_login_attempts = $1, locked_at = now() WHERE id = $2', [attempts, user.id]);
            await logAction({ user: null, ip: req.ip }, 'status_change', 'user', user.id, user.display_name, {
                locked: { before: 'false', after: 'true (too many failed login attempts)' },
            });
            return res.status(403).render('login', { error: 'This account is now locked after too many failed attempts. Ask an administrator to unlock it.' });
        }
        await pool.query('UPDATE users SET failed_login_attempts = $1 WHERE id = $2', [attempts, user.id]);
        return res.status(401).render('login', { error: genericError });
    }

    // A correct password resets the failed-attempt counter.
    if (user.failed_login_attempts > 0) {
        await pool.query('UPDATE users SET failed_login_attempts = 0 WHERE id = $1', [user.id]);
    }

    const expiresIn = remember_me ? `${REMEMBER_ME_DAYS}d` : `${SESSION_HOURS}h`;
    const maxAge = remember_me ? REMEMBER_ME_DAYS * 24 * 60 * 60 * 1000 : SESSION_HOURS * 60 * 60 * 1000;

    const token = jwt.sign(
        { typ: 'staff', id: user.id, email: user.email, role: user.role, display_name: user.display_name },
        JWT_SECRET,
        { expiresIn }
    );

    res.cookie('royalnest_session', token, {
        httpOnly: true,
        // Tied to whether THIS request actually arrived over HTTPS,
        // not just NODE_ENV - a cookie marked Secure is silently
        // refused by the browser over plain HTTP, which is exactly
        // what was breaking login on a server accessed by IP:port
        // without HTTPS in front of it yet. This adapts automatically
        // the moment HTTPS is added later, with nothing to remember
        // to change.
        secure: req.secure,
        sameSite: 'strict',
        maxAge,
    });

    req.user = { id: user.id, display_name: user.display_name };
    await logAction(req, 'login', 'user', user.id, user.display_name);

    res.redirect('/dashboard');
});

router.post('/logout', (req, res) => {
    res.clearCookie('royalnest_session');
    res.redirect('/login');
});

// ---------- Forgot Password ----------
router.get('/forgot-password', (req, res) => {
    res.render('forgot-password', { error: null, sent: false });
});

router.post('/forgot-password', async (req, res) => {
    const { email } = req.body;
    if (!email) {
        return res.status(400).render('forgot-password', { error: 'Enter your email address.', sent: false });
    }

    const user = (await pool.query(
        'SELECT * FROM users WHERE email = $1 AND is_active = TRUE', [email.toLowerCase().trim()]
    )).rows[0];

    // Always show the same "check your email" message whether or not
    // the address is real - so this form can never be used to
    // discover which email addresses have accounts.
    if (user) {
        let token = user.reset_token;
        // Reuse an existing, still-valid token instead of always
        // minting a new one. Without this, requesting a reset link
        // twice in a row (impatience, a slow inbox, testing) silently
        // invalidates the first email the moment the second one is
        // requested - the first link then looks broken even though
        // nothing is actually wrong, which is exactly the symptom
        // "every link I click says invalid" describes if that's what
        // happened. Reusing means every email sent within the same
        // hour-long window points at the one link that's genuinely
        // still good.
        const stillValid = user.reset_token && user.reset_token_expires && new Date(user.reset_token_expires) > new Date();
        let expires = user.reset_token_expires;
        if (!stillValid) {
            token = crypto.randomBytes(32).toString('hex');
            expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
            await pool.query('UPDATE users SET reset_token = $1, reset_token_expires = $2 WHERE id = $3', [token, expires, user.id]);
        }

        const resetUrl = `${req.protocol}://${req.get('host')}/reset-password/${token}`;
        try {
            await sendPasswordResetEmail(user.email, resetUrl);
        } catch (err) {
            // Already logged in full detail inside sendPasswordResetEmail
            // (SMTP host/port, the exact error code and server response).
            // Deliberately not re-thrown here - the person requesting a
            // reset always sees the same "check your email" response
            // whether or not sending actually succeeded, both so this
            // can never be used to probe which addresses have accounts,
            // and so a delivery problem doesn't show them a confusing
            // error page instead of a normal-looking result.
        }
        await logAction(req, 'update', 'user', user.id, user.display_name, {
            password_reset_requested: { before: '', after: 'yes' },
        });
    }

    res.render('forgot-password', { error: null, sent: true });
});

router.get('/reset-password/:token', async (req, res) => {
    // Defensive trim - a token pasted from an email or a wrapped log
    // line can pick up leading/trailing whitespace or a stray newline
    // without it being visible to the eye.
    const token = (req.params.token || '').trim();

    const user = (await pool.query(
        'SELECT * FROM users WHERE reset_token = $1 AND reset_token_expires > now()', [token]
    )).rows[0];

    if (!user) {
        // Diagnostic only - visible in `docker compose logs app`,
        // never shown to the person clicking the link. Distinguishes
        // "no such token at all" (wrong/stale/already-used link) from
        // "token exists but expired" (with exactly how long ago), so
        // the actual cause is visible in the log instead of guessed at.
        const anyMatch = (await pool.query(
            'SELECT email, reset_token_expires FROM users WHERE reset_token = $1', [token]
        )).rows[0];
        if (anyMatch) {
            console.log(`[reset-password] Token matched ${anyMatch.email} but expired at ${anyMatch.reset_token_expires} (server time now: ${new Date().toISOString()}).`);
        } else {
            console.log(`[reset-password] No user has this token at all (token length received: ${token.length}). Likely an old/already-used link, or a second reset request overwrote it before this one was clicked.`);
        }
        return res.render('reset-password', { error: 'This reset link is invalid or has expired. Request a new one.', token: null });
    }
    res.render('reset-password', { error: null, token });
});

router.post('/reset-password/:token', async (req, res) => {
    const { password, password_confirm } = req.body;
    const token = (req.params.token || '').trim();

    const user = (await pool.query(
        'SELECT * FROM users WHERE reset_token = $1 AND reset_token_expires > now()', [token]
    )).rows[0];

    if (!user) {
        return res.render('reset-password', { error: 'This reset link is invalid or has expired. Request a new one.', token: null });
    }
    if (!password || password.length < 10) {
        return res.render('reset-password', { error: 'Password must be at least 10 characters.', token });
    }
    if (password !== password_confirm) {
        return res.render('reset-password', { error: 'Passwords do not match.', token });
    }

    const hash = await bcrypt.hash(password, 12);
    // Setting a new password also unlocks the account and clears the
    // failed-attempt counter - a successful reset is proof of
    // identity via the emailed link, so there's no reason to leave a
    // previously-locked account still locked afterward.
    await pool.query(
        `UPDATE users SET password_hash = $1, reset_token = NULL, reset_token_expires = NULL,
             failed_login_attempts = 0, locked_at = NULL, updated_at = now()
         WHERE id = $2`,
        [hash, user.id]
    );
    await logAction(req, 'update', 'user', user.id, user.display_name, {
        password: { before: '(hidden)', after: '(reset via email link)' },
    });

    res.redirect('/login');
});

// ---------- Change Password (self-service, while logged in) ----------
router.get('/account/password', requireAuth, (req, res) => {
    res.render('change-password', { error: null, saved: req.query.saved === '1' });
});

router.post('/account/password', requireAuth, async (req, res) => {
    const { current_password, new_password, new_password_confirm } = req.body;

    const user = (await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id])).rows[0];
    if (!user) {
        return res.redirect('/login');
    }

    const currentMatches = await bcrypt.compare(current_password || '', user.password_hash);
    if (!currentMatches) {
        return res.render('change-password', { error: 'Your current password is incorrect.', saved: false });
    }
    if (!new_password || new_password.length < 10) {
        return res.render('change-password', { error: 'New password must be at least 10 characters.', saved: false });
    }
    if (new_password !== new_password_confirm) {
        return res.render('change-password', { error: 'New passwords do not match.', saved: false });
    }

    const hash = await bcrypt.hash(new_password, 12);
    await pool.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [hash, user.id]);
    await logAction(req, 'update', 'user', user.id, user.display_name, {
        password: { before: '(hidden)', after: '(changed by user)' },
    });

    res.redirect('/account/password?saved=1');
});

module.exports = router;
