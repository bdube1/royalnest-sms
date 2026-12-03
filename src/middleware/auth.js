const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { ALL_PERMISSIONS } = require('../services/permissions');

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
            `SELECT u.id, u.email, u.display_name, u.role, r.name AS role_name,
                    COALESCE(r.is_admin, FALSE) AS is_admin, COALESCE(r.limited_to_classes, FALSE) AS limited_to_classes
             FROM users u LEFT JOIN roles r ON r.key = u.role
             WHERE u.id = $1 AND u.is_active = TRUE`,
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
        // Privileges come from the user's role, looked up fresh every request,
        // so a change to a role applies on the very next click.
        if (req.user.is_admin) {
            req.user.permissions = ALL_PERMISSIONS.slice();
        } else {
            const perms = await pool.query('SELECT permission FROM role_permissions WHERE role_key = $1', [req.user.role]);
            req.user.permissions = perms.rows.map((r) => r.permission);
        }
        if (req.user.limited_to_classes) {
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

/** True when the signed-in user's role grants any of these privileges. */
function can(user, ...permissions) {
    if (!user) return false;
    if (user.is_admin) return true;
    return permissions.some((p) => (user.permissions || []).includes(p));
}

/** Restricts a route to users whose role grants any of the given privileges. */
function requirePermission(...permissions) {
    return (req, res, next) => {
        if (!req.user) {
            return res.redirect('/login');
        }
        if (can(req.user, ...permissions)) {
            return next();
        }
        res.status(403).render('error', {
            message: 'You do not have permission to view this page.',
        });
    };
}

/**
 * Users whose role is limited to their classes (teachers) may only act on
 * their own assigned classes - enforced here at the data layer, not just by
 * hiding menu items, so guessing a URL never reaches another class.
 * getClassFromRequest may return a value or a Promise (looked up from the
 * database rather than trusted from the request).
 */
function requireOwnClass(getClassFromRequest) {
    return async (req, res, next) => {
        if (!req.user.limited_to_classes) {
            return next();
        }
        const requestedClass = await getClassFromRequest(req);
        if (requestedClass && !(req.user.classes || []).includes(requestedClass)) {
            return res.status(403).render('error', { message: 'You can only access your own assigned class(es).' });
        }
        next();
    };
}

module.exports = { attachUser, requireAuth, requirePermission, requireOwnClass, can };
