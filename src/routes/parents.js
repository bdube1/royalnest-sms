const express = require('express');
const pool = require('../db/pool');
const { logAction, diff } = require('../services/audit');
const { getParentChildren, sendParentPortalInvite } = require('../services/parents');
const { requireAuth, requirePermission } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);
router.use(requirePermission('parents.manage'));

router.get('/', async (req, res) => {
    const { q } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;
    if (q) {
        conditions.push(`(full_name ILIKE $${i} OR email ILIKE $${i} OR phone ILIKE $${i})`);
        params.push(`%${q}%`);
        i++;
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const parents = (await pool.query(
        `SELECT p.* FROM parents p ${where} ORDER BY full_name`,
        params
    )).rows;

    // Each parent's children, by name - fetched per parent rather than
    // one big join, since the list is staff-facing and small enough
    // that clarity matters more than shaving off a handful of queries.
    for (const parent of parents) {
        parent.children = await getParentChildren(parent.id);
    }

    const totalParents = (await pool.query('SELECT COUNT(*) AS c FROM parents')).rows[0].c;

    res.render('parents/index', { parents, totalParents, q: q || '', saved: req.query.saved === '1' });
});

router.get('/new', (req, res) => {
    res.render('parents/form', { parent: null, children: [] });
});

router.post('/', async (req, res) => {
    const { full_name, email, phone, relationship } = req.body;
    if (!full_name) {
        return res.status(400).render('error', { message: 'Parent name is required.' });
    }
    if (email) {
        const existing = (await pool.query('SELECT id FROM parents WHERE email = $1', [email.toLowerCase().trim()])).rows[0];
        if (existing) {
            return res.status(400).render('error', { message: 'A parent with that email already exists - find them in the Parents list instead of creating a duplicate.' });
        }
    }
    const result = await pool.query(
        'INSERT INTO parents (full_name, email, phone, relationship) VALUES ($1,$2,$3,$4) RETURNING id',
        [full_name, email ? email.toLowerCase().trim() : null, phone || null, relationship || null]
    );
    await logAction(req, 'create', 'parent', result.rows[0].id, full_name);
    res.redirect('/parents?saved=1');
});

router.get('/:id', async (req, res) => {
    const parent = (await pool.query('SELECT * FROM parents WHERE id = $1', [req.params.id])).rows[0];
    if (!parent) {
        return res.status(404).render('error', { message: 'Parent not found.' });
    }
    const children = await getParentChildren(parent.id);
    res.render('parents/form', { parent, children, saved: req.query.saved === '1', invited: req.query.invited === '1' });
});

router.post('/:id', async (req, res) => {
    const before = (await pool.query('SELECT * FROM parents WHERE id = $1', [req.params.id])).rows[0];
    if (!before) {
        return res.status(404).render('error', { message: 'Parent not found.' });
    }
    const { full_name, email, phone, relationship } = req.body;
    const after = {
        full_name: full_name || before.full_name,
        // Every field falls back to its existing value when the
        // request doesn't include it - the same rule full_name
        // already followed, now applied consistently. Without this,
        // any incomplete POST to this route (a partial form submit,
        // a stray request, a future bug elsewhere) silently wipes a
        // real family's contact details instead of leaving them
        // untouched.
        email: email !== undefined ? (email ? email.toLowerCase().trim() : null) : before.email,
        phone: phone !== undefined ? (phone || null) : before.phone,
        relationship: relationship !== undefined ? (relationship || null) : before.relationship,
    };

    if (after.email && after.email !== before.email) {
        const clash = (await pool.query('SELECT id FROM parents WHERE email = $1 AND id != $2', [after.email, before.id])).rows[0];
        if (clash) {
            return res.status(400).render('error', { message: 'Another parent already uses that email address.' });
        }
    }

    await pool.query(
        'UPDATE parents SET full_name=$1, email=$2, phone=$3, relationship=$4, updated_at=now() WHERE id=$5',
        [after.full_name, after.email, after.phone, after.relationship, before.id]
    );

    const changes = diff(
        { full_name: before.full_name, email: before.email || '', phone: before.phone || '', relationship: before.relationship || '' },
        { full_name: after.full_name, email: after.email || '', phone: after.phone || '', relationship: after.relationship || '' }
    );
    if (Object.keys(changes).length) {
        await logAction(req, 'update', 'parent', before.id, after.full_name, changes);
    }

    res.redirect(`/parents/${before.id}?saved=1`);
});

router.post('/:id/toggle-active', async (req, res) => {
    const parent = (await pool.query('SELECT * FROM parents WHERE id = $1', [req.params.id])).rows[0];
    if (!parent) {
        return res.status(404).render('error', { message: 'Parent not found.' });
    }
    const newStatus = !parent.is_active;
    await pool.query('UPDATE parents SET is_active = $1, updated_at = now() WHERE id = $2', [newStatus, parent.id]);
    await logAction(req, 'status_change', 'parent', parent.id, parent.full_name, {
        is_active: { before: String(parent.is_active), after: String(newStatus) },
    });
    res.redirect('/parents?saved=1');
});

router.post('/:id/invite', async (req, res) => {
    const parent = (await pool.query('SELECT * FROM parents WHERE id = $1', [req.params.id])).rows[0];
    if (!parent) {
        return res.status(404).render('error', { message: 'Parent not found.' });
    }
    if (!parent.email) {
        return res.status(400).render('error', { message: 'This parent has no email address on file - add one before sending a Portal invite.' });
    }
    await sendParentPortalInvite(parent, req);
    await logAction(req, 'update', 'parent', parent.id, parent.full_name, {
        portal_invite_sent: { before: '', after: 'yes' },
    });
    res.redirect(`/parents/${parent.id}?invited=1`);
});

module.exports = router;
