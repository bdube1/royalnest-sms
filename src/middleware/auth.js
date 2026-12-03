const jwt = require('jsonwebtoken');
const pool = require('../db/pool');

const JWT_SECRET = process.env.JWT_SECRET;

/**
 * Reads the session cookie, verifies its signature, and then - this
 * is the important part - looks the user up fresh in the database on
 * every request, rather than trusting the token's payload as-is.
 *
 * Why this matters: a JWT's signature staying valid only proves it
 * was genuinely issued by this server at some point in the last 8
 * hours - it says nothing about whether that user still exists or is
 * still active right now. Without this check, deleting or
 * deactivating a staff account has no effect on a session they're
 * already holding until it naturally expires - directly contradicting
 * "revoke a departing staff member's access immediately" from the
 * confirmed spec. It's also what caused a real crash: after a
 * database reset, an old browser session for a now-nonexistent user
 * ID still passed signature verification, then failed later with a
 * foreign-key error the moment that ID was used to record who created
 * something. Looking the user up here means that session is instead
 * cleanly logged out on the very next request, with no crash.
 */
async function attachUser(req, res, next) {
    const token = req.cookies?.royalnest_session;
    if (!token) {
        req.user = null;
        return next();
    }

    let payload;
    try {
        payload = jwt.verify(token, JWT_SECRET);
    } catch (err) {
        req.user = null;
        return next();
    }
    // A parent's session is never a staff session (older sessions without a type still work until they expire).
    if (payload.typ && payload.typ !== 'staff') {
        req.user = null;
        return next();
    }

    try {
        const result = await pool.query(
            'SELECT id, email, display_name, role FROM users WHERE id = $1 AND is_active = TRUE',
            [payload.id]
        );
        if (result.rows.length === 0) {
            // The account behind this session no longer exists, or has
            // been deactivated - treat it as logged out, and clear the
            // stale cookie so the browser stops sending it.
            req.user = null;
            res.clearCookie('royalnest_session');
            return next();
        }
        req.user = result.rows[0];

        // A teacher's classes are looked up fresh here too, same as
        // the rest of req.user - so adding or removing a class from a
        // teacher's account takes effect on their very next request,
        // not only after they log out and back in.
        if (req.user.role === 'teacher') {
            const classRows = await pool.query('SELECT class FROM teacher_classes WHERE user_id = $1', [req.user.id]);
            req.user.classes = classRows.rows.map(r => r.class);
        } else {
            req.user.classes = [];
        }
    } catch (err) {
        req.user = null;
    }
    next();
}

function requireAuth(req, res, next) {
    if (!req.user) {
        return res.redirect('/login');
    }
    next();
}

/**
 * Restricts a route to one or more roles. Admin always passes,
 * regardless of which roles are listed - matching the confirmed spec
 * (Administrator/Proprietor can do everything).
 */
function requireRole(...allowedRoles) {
    return (req, res, next) => {
        if (!req.user) {
            return res.redirect('/login');
        }
        if (req.user.role === 'admin' || allowedRoles.includes(req.user.role)) {
            return next();
        }
        res.status(403).render('error', {
            message: 'You do not have permission to view this page.',
        });
    };
}

/**
 * A teacher may only ever act on their own assigned class. This is
 * enforced here, at the data layer, not just by hiding menu items -
 * so a teacher can never reach another class's records even by
 * guessing a URL. Admin and Office Staff are never restricted by
 * class (Office Staff has no attendance/report access at all - that's
 * gated by requireRole separately).
 *
 * getClassFromRequest may return a plain value or a Promise (e.g.
 * when it needs to look the class up from the database, rather than
 * trust an unverified value submitted in the request itself) - always
 * awaited here, so either kind of function behaves correctly.
 */
function requireOwnClass(getClassFromRequest) {
    return async (req, res, next) => {
        if (req.user.role === 'admin') {
            return next();
        }
        if (req.user.role !== 'teacher') {
            return res.status(403).render('error', { message: 'You do not have permission to do this.' });
        }
        const requestedClass = await getClassFromRequest(req);
        if (requestedClass && !(req.user.classes || []).includes(requestedClass)) {
            return res.status(403).render('error', { message: 'You can only access your own assigned class(es).' });
        }
        next();
    };
}

module.exports = { attachUser, requireAuth, requireRole, requireOwnClass };
