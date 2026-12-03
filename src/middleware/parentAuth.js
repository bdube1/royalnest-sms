const jwt = require('jsonwebtoken');
const pool = require('../db/pool');

const JWT_SECRET = process.env.JWT_SECRET;

/**
 * Completely separate from staff auth (middleware/auth.js): its own
 * cookie name, its own table, its own session shape. A parent session
 * and a staff session can never be confused for one another, and a
 * parent account can never accidentally gain staff-side access even
 * if the same JWT_SECRET signs both (the cookie names differ, and
 * every parent route only ever looks at the parent cookie).
 *
 * Same "look the account up fresh on every request" pattern as staff
 * auth, for the same reason: a deactivated or deleted parent account
 * must lose access on its very next request, not whenever an old
 * session happens to expire.
 */
async function attachParent(req, res, next) {
    const token = req.cookies?.royalnest_parent_session;
    if (!token) {
        req.parent = null;
        return next();
    }

    let payload;
    try {
        payload = jwt.verify(token, JWT_SECRET);
    } catch (err) {
        req.parent = null;
        return next();
    }
    // A staff session is never a parent session (older sessions without a type still work until they expire).
    if (payload.typ && payload.typ !== 'parent') {
        req.parent = null;
        return next();
    }

    try {
        const result = await pool.query(
            'SELECT id, email, full_name FROM parents WHERE id = $1 AND is_active = TRUE',
            [payload.id]
        );
        if (result.rows.length === 0) {
            req.parent = null;
            res.clearCookie('royalnest_parent_session');
            return next();
        }
        req.parent = result.rows[0];
    } catch (err) {
        req.parent = null;
    }
    next();
}

function requireParentAuth(req, res, next) {
    if (!req.parent) {
        // req.baseUrl reflects whichever router actually invoked this
        // middleware - correct regardless of what the mount point is
        // named, with nothing hardcoded here to keep in sync with it.
        return res.redirect(req.baseUrl + '/login');
    }
    next();
}

/**
 * The single most important check in the whole portal: confirms the
 * student being requested actually belongs to the logged-in parent.
 * Every parent-facing route that takes a student ID must call this
 * before returning anything about that student - it's what makes
 * "a parent can only ever see their own children" a data-layer fact
 * rather than a hope resting on the UI never linking to the wrong ID.
 */
async function requireOwnChild(req, res, next) {
    const student = (await pool.query(
        'SELECT * FROM students WHERE id = $1 AND parent_id = $2',
        [req.params.studentId || req.params.id, req.parent.id]
    )).rows[0];
    if (!student) {
        return res.status(403).render('error', { message: 'You do not have access to this record.' });
    }
    req.student = student;
    next();
}

// The one place the Parent Portal's mount point is actually written
// down. Every route inside the portal itself derives this dynamically
// from req.baseUrl instead of hardcoding it - but a request that
// originates from the *staff* side (an admin sending a portal invite,
// for instance) has no portal request to derive it from, so that one
// legitimate case imports this single constant rather than repeating
// the literal string.
const PARENT_PORTAL_BASE_PATH = '/parent';

module.exports = { attachParent, requireParentAuth, requireOwnChild, PARENT_PORTAL_BASE_PATH };
