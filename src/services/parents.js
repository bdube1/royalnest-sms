const pool = require('../db/pool');

/**
 * Finds an existing parent by email, or creates a new one. This is
 * the core of "don't create a second account for the same family" -
 * every place a student gets created (manual add, enrolment from an
 * application) calls this instead of inserting into `parents`
 * directly, so two siblings with the same parent email always end up
 * linked to exactly one parent record, not two.
 *
 * If a parent with this email already exists, their stored name/phone
 * is left as-is even if this call's values differ slightly (e.g. a
 * typo fixed on one child's form but not the other) - deliberately
 * not overwritten automatically, so editing one child's application
 * can never silently rewrite a parent's saved details out from under
 * their other children. Update the parent directly from the Parents
 * page if a correction is genuinely needed.
 */
async function findOrCreateParent({ full_name, email, phone, relationship }) {
    const normalizedEmail = email ? email.toLowerCase().trim() : null;
    const normalizedName = full_name ? full_name.trim() : null;

    if (normalizedEmail) {
        const existing = await pool.query('SELECT * FROM parents WHERE email = $1', [normalizedEmail]);
        if (existing.rows.length) {
            return { parent: existing.rows[0], created: false };
        }
    }

    // Nothing to create a parent record from - a student can exist
    // without one yet (e.g. added before guardian details are known),
    // rather than forcing a placeholder name into a real record.
    if (!normalizedName && !normalizedEmail) {
        return { parent: null, created: false };
    }

    const result = await pool.query(
        `INSERT INTO parents (full_name, email, phone, relationship) VALUES ($1,$2,$3,$4) RETURNING *`,
        [normalizedName || 'Unknown', normalizedEmail, phone || null, relationship || null]
    );
    return { parent: result.rows[0], created: true };
}

async function getParentChildren(parentId) {
    const result = await pool.query(
        'SELECT id, full_name, student_number, class, status FROM students WHERE parent_id = $1 ORDER BY full_name',
        [parentId]
    );
    return result.rows;
}

/**
 * Generates a fresh invite/reset token for a parent and emails them a
 * "set your password" link - used both the first time a parent gets
 * portal access, and any later time an admin wants to resend it (e.g.
 * they never completed setup, or lost the original email). This is
 * the exact same mechanism as "forgot password" - setting a password
 * for the first time and resetting a forgotten one are functionally
 * the same action, so they share one flow rather than two.
 */
async function sendParentPortalInvite(parent, req) {
    const crypto = require('crypto');
    const { sendPasswordResetEmail } = require('./email');

    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // invite links last longer than a forgot-password reset (7 days, not 1 hour) - a parent may not check email as promptly as staff would
    await pool.query('UPDATE parents SET reset_token = $1, reset_token_expires = $2 WHERE id = $3', [token, expires, parent.id]);

    const { PARENT_PORTAL_BASE_PATH } = require('../middleware/parentAuth');
    // Invites are sent from the staff site, but the link must open the Parent Portal's own address.
    const portalBase = (process.env.PORTAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const inviteUrl = `${portalBase}${PARENT_PORTAL_BASE_PATH}/set-password/${token}`;
    await sendPasswordResetEmail(parent.email, inviteUrl);
    return inviteUrl;
}

module.exports = { findOrCreateParent, getParentChildren, sendParentPortalInvite };
