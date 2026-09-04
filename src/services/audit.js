const pool = require('../db/pool');

/**
 * Record one audit entry. The single function every route calls -
 * nothing writes to audit_log directly, so the format stays
 * consistent everywhere and there is exactly one place that could
 * ever be wrong.
 *
 * @param {object} req - the Express request, used to pull the
 *   logged-in user and their IP address.
 * @param {string} action - 'create' | 'update' | 'delete' | 'status_change' | 'login'
 * @param {string} objectType - 'student' | 'application' | 'user'
 * @param {string|null} objectId
 * @param {string} objectLabel - human-readable label (e.g. the student's name)
 * @param {object|null} changes - { field: { before, after } }
 */
async function logAction(req, action, objectType, objectId, objectLabel, changes = null) {
    const user = req.user || null;
    const ip = req.ip || req.connection?.remoteAddress || null;

    await pool.query(
        `INSERT INTO audit_log (user_id, user_name, action, object_type, object_id, object_label, changes, ip_address)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
            user ? user.id : null,
            user ? user.display_name : 'System',
            action,
            objectType,
            objectId,
            objectLabel,
            changes ? JSON.stringify(changes) : null,
            ip,
        ]
    );
}

/**
 * Compare two plain objects field-by-field and return only the
 * fields that actually changed, in { field: { before, after } } shape.
 * Mirrors the exact same helper from the WordPress build, since the
 * logic is identical regardless of platform.
 */
function diff(before, after) {
    const changed = {};
    const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
    for (const key of keys) {
        const b = before?.[key] ?? '';
        const a = after?.[key] ?? '';
        if (b !== a) {
            changed[key] = { before: b, after: a };
        }
    }
    return changed;
}

async function getAuditLog({ objectType, userId, dateFrom, dateTo, limit = 50, offset = 0 } = {}) {
    const conditions = [];
    const params = [];
    let i = 1;

    if (objectType) { conditions.push(`object_type = $${i++}`); params.push(objectType); }
    if (userId) { conditions.push(`user_id = $${i++}`); params.push(userId); }
    if (dateFrom) { conditions.push(`logged_at >= $${i++}`); params.push(dateFrom); }
    if (dateTo) { conditions.push(`logged_at <= $${i++}`); params.push(dateTo); }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit, offset);

    const result = await pool.query(
        `SELECT * FROM audit_log ${where} ORDER BY logged_at DESC LIMIT $${i++} OFFSET $${i++}`,
        params
    );
    return result.rows;
}

module.exports = { logAction, diff, getAuditLog };
