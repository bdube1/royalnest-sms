const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const pool = require('../db/pool');
const { logAction, diff } = require('../services/audit');
const { getClassOptions } = require('../services/fees');
const { requireAuth, requirePermission } = require('../middleware/auth');

const jwt = require('jsonwebtoken');

// The roles a user can be given, for the dropdowns.
async function getRoles() {
    return (await pool.query('SELECT key, name, is_admin, limited_to_classes FROM roles ORDER BY is_admin DESC, name')).rows;
}

// Refuses a change that would leave nobody able to manage the system.
async function wouldRemoveLastAdmin(userId, newRole, newActive) {
    const adminRoles = (await pool.query('SELECT key FROM roles WHERE is_admin')).rows.map((r) => r.key);
    const target = (await pool.query('SELECT role, is_active FROM users WHERE id = $1', [userId])).rows[0];
    if (!target || !adminRoles.includes(target.role) || !target.is_active) return false;
    const stillAdmin = adminRoles.includes(newRole) && newActive;
    if (stillAdmin) return false;
    const others = (await pool.query(
        'SELECT COUNT(*)::int AS c FROM users WHERE id <> $1 AND is_active AND role = ANY($2)', [userId, adminRoles]
    )).rows[0].c;
    return others === 0;
}

const router = express.Router();
router.use(requireAuth);

// A new temporary password is shown once, on the next page only. It travels in a short-lived,
// signed, httpOnly cookie rather than the address bar, so it never lands in browser history,
// server logs or a Referer header.
const TEMP_PW_COOKIE = 'royalnest_temp_pw';
function showTempPasswordOnce(req, res, tempPassword) {
    const token = jwt.sign({ typ: 'temp_pw', pw: tempPassword }, process.env.JWT_SECRET, { expiresIn: '2m' });
    res.cookie(TEMP_PW_COOKIE, token, { httpOnly: true, secure: req.secure, sameSite: 'strict', path: '/users', maxAge: 2 * 60 * 1000 });
    res.redirect('/users?saved=1');
}
function takeTempPassword(req, res) {
    const token = req.cookies?.[TEMP_PW_COOKIE];
    if (!token) return null;
    res.clearCookie(TEMP_PW_COOKIE, { path: '/users' });
    try {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        return payload.typ === 'temp_pw' ? payload.pw : null;
    } catch (err) {
        return null;
    }
}
router.use(requirePermission('users.manage'));

router.get('/', async (req, res) => {
    const users = (await pool.query(
        `SELECT u.id, u.email, u.display_name, u.role, u.is_active, u.locked_at, u.failed_login_attempts,
                COALESCE(r.name, u.role) AS role_name, COALESCE(r.limited_to_classes, FALSE) AS limited_to_classes
         FROM users u LEFT JOIN roles r ON r.key = u.role ORDER BY u.is_active DESC, u.display_name`
    )).rows;

    // Every teacher's classes, grouped by user id, so the list page
    // can show them without a separate query per row.
    const classRows = (await pool.query('SELECT user_id, class FROM teacher_classes')).rows;
    const classesByUser = {};
    classRows.forEach((r) => {
        if (!classesByUser[r.user_id]) classesByUser[r.user_id] = [];
        classesByUser[r.user_id].push(r.class);
    });
    users.forEach((u) => { u.classes = classesByUser[u.id] || []; });

    res.render('users/index', {
        users, classOptions: await getClassOptions(), roles: await getRoles(),
        saved: req.query.saved === '1', tempPassword: takeTempPassword(req, res),
    });
});

router.post('/', async (req, res) => {
    const { email, display_name, role } = req.body;
    if (!email || !display_name || !role) {
        return res.status(400).render('error', { message: 'Email, name, and role are all required.' });
    }
    if (!(await getRoles()).some((r) => r.key === role)) {
        return res.status(400).render('error', { message: 'Invalid role.' });
    }

    const existing = (await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase().trim()])).rows[0];
    if (existing) {
        return res.status(400).render('error', { message: 'A user with that email already exists.' });
    }

    // A random temporary password, shown once to the admin so they can
    // pass it on securely - never emailed automatically, so it never
    // sits in an inbox.
    const tempPassword = crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '');
    const hash = await bcrypt.hash(tempPassword, 12);

    const result = await pool.query(
        `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ($1,$2,$3,$4,TRUE) RETURNING id`,
        [email.toLowerCase().trim(), hash, display_name, role]
    );
    await logAction(req, 'create', 'user', result.rows[0].id, display_name, { role: { before: '', after: role } });

    showTempPasswordOnce(req, res, tempPassword);
});

router.post('/:id/classes', async (req, res) => {
    const user = (await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id])).rows[0];
    if (!user) {
        return res.status(404).render('error', { message: 'User not found.' });
    }
    const newClasses = [].concat(req.body.classes || []);
    const before = (await pool.query('SELECT class FROM teacher_classes WHERE user_id = $1', [user.id])).rows.map(r => r.class);

    await pool.query('DELETE FROM teacher_classes WHERE user_id = $1', [user.id]);
    for (const cls of newClasses) {
        await pool.query('INSERT INTO teacher_classes (user_id, class) VALUES ($1,$2) ON CONFLICT DO NOTHING', [user.id, cls]);
    }

    const changes = diff({ classes: before.sort().join(', ') }, { classes: newClasses.sort().join(', ') });
    if (Object.keys(changes).length) {
        await logAction(req, 'update', 'user', user.id, user.display_name, changes);
    }
    res.redirect('/users?saved=1');
});

// ---------- Edit basic details ----------
router.get('/:id/edit', async (req, res) => {
    const user = (await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id])).rows[0];
    if (!user) {
        return res.status(404).render('error', { message: 'User not found.' });
    }
    res.render('users/edit', { user, roles: await getRoles() });
});

router.post('/:id/edit', async (req, res) => {
    const before = (await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id])).rows[0];
    if (!before) {
        return res.status(404).render('error', { message: 'User not found.' });
    }
    const { display_name, email, role } = req.body;
    if (!display_name || !email || !role) {
        return res.status(400).render('error', { message: 'Name, email, and role are all required.' });
    }
    if (!(await getRoles()).some((r) => r.key === role)) {
        return res.status(400).render('error', { message: 'Invalid role.' });
    }
    if (await wouldRemoveLastAdmin(before.id, role, before.is_active)) {
        return res.status(400).render('error', { message: 'This is the only active administrator. Make someone else an administrator first.' });
    }
    const normalizedEmail = email.toLowerCase().trim();
    if (normalizedEmail !== before.email) {
        const clash = (await pool.query('SELECT id FROM users WHERE email = $1 AND id != $2', [normalizedEmail, before.id])).rows[0];
        if (clash) {
            return res.status(400).render('error', { message: 'Another user already uses that email address.' });
        }
    }

    await pool.query(
        'UPDATE users SET display_name=$1, email=$2, role=$3, updated_at=now() WHERE id=$4',
        [display_name, normalizedEmail, role, before.id]
    );

    const changes = diff(
        { display_name: before.display_name, email: before.email, role: before.role },
        { display_name, email: normalizedEmail, role }
    );
    if (Object.keys(changes).length) {
        await logAction(req, 'update', 'user', before.id, display_name, changes);
    }

    res.redirect('/users?saved=1');
});

router.post('/:id/unlock', async (req, res) => {
    const user = (await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id])).rows[0];
    if (!user) {
        return res.status(404).render('error', { message: 'User not found.' });
    }
    await pool.query('UPDATE users SET locked_at = NULL, failed_login_attempts = 0 WHERE id = $1', [user.id]);
    await logAction(req, 'status_change', 'user', user.id, user.display_name, {
        locked: { before: 'true', after: 'false (unlocked by admin)' },
    });
    res.redirect('/users?saved=1');
});

router.post('/:id/reset-password', async (req, res) => {
    const user = (await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id])).rows[0];
    if (!user) {
        return res.status(404).render('error', { message: 'User not found.' });
    }
    const tempPassword = crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '');
    const hash = await bcrypt.hash(tempPassword, 12);
    await pool.query(
        `UPDATE users SET password_hash = $1, failed_login_attempts = 0, locked_at = NULL, updated_at = now() WHERE id = $2`,
        [hash, user.id]
    );
    await logAction(req, 'update', 'user', user.id, user.display_name, {
        password: { before: '(hidden)', after: '(reset by admin)' },
    });
    showTempPasswordOnce(req, res, tempPassword);
});

router.post('/:id/toggle-active', async (req, res) => {
    const user = (await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id])).rows[0];
    if (!user) {
        return res.status(404).render('error', { message: 'User not found.' });
    }
    if (user.id === req.user.id) {
        return res.status(400).render('error', { message: 'You cannot deactivate your own account.' });
    }
    const newStatus = !user.is_active;
    if (await wouldRemoveLastAdmin(user.id, user.role, newStatus)) {
        return res.status(400).render('error', { message: 'This is the only active administrator. Make someone else an administrator first.' });
    }
    await pool.query('UPDATE users SET is_active = $1, updated_at = now() WHERE id = $2', [newStatus, user.id]);
    await logAction(req, 'status_change', 'user', user.id, user.display_name, {
        is_active: { before: String(user.is_active), after: String(newStatus) },
    });
    res.redirect('/users?saved=1');
});

module.exports = router;
