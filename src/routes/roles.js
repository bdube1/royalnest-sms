const express = require('express');
const pool = require('../db/pool');
const { logAction } = require('../services/audit');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { PERMISSION_GROUPS, ALL_PERMISSIONS } = require('../services/permissions');

const router = express.Router();
router.use(requireAuth);
router.use(requirePermission('roles.manage'));

async function loadRoles() {
    const roles = (await pool.query(
        `SELECT r.*, (SELECT COUNT(*)::int FROM users u WHERE u.role = r.key AND u.is_active) AS user_count
         FROM roles r ORDER BY r.is_admin DESC, r.is_system DESC, r.name`
    )).rows;
    const perms = (await pool.query('SELECT role_key, permission FROM role_permissions')).rows;
    roles.forEach((r) => { r.permissions = r.is_admin ? ALL_PERMISSIONS.slice() : perms.filter((p) => p.role_key === r.key).map((p) => p.permission); });
    return roles;
}

const labelFor = (key) => PERMISSION_GROUPS.flatMap((g) => g.items).find((i) => i.key === key)?.label || key;

router.get('/', async (req, res) => {
    res.render('roles/index', { roles: await loadRoles(), labelFor, saved: req.query.saved === '1' });
});

router.get('/new', (req, res) => {
    res.render('roles/form', { role: { key: '', name: '', description: '', is_admin: false, limited_to_classes: false, is_system: false, permissions: [] }, groups: PERMISSION_GROUPS, error: null });
});

router.get('/:key/edit', async (req, res) => {
    const role = (await loadRoles()).find((r) => r.key === req.params.key);
    if (!role) return res.status(404).render('error', { message: 'Role not found.' });
    res.render('roles/form', { role, groups: PERMISSION_GROUPS, error: null });
});

function readForm(body) {
    const permissions = [].concat(body.permissions || []).filter((p) => ALL_PERMISSIONS.includes(p));
    return {
        name: String(body.name || '').trim(),
        description: String(body.description || '').trim() || null,
        limited_to_classes: body.limited_to_classes === '1',
        permissions: [...new Set(permissions)],
    };
}

async function savePermissions(key, permissions) {
    await pool.query('DELETE FROM role_permissions WHERE role_key = $1', [key]);
    for (const p of permissions) {
        await pool.query('INSERT INTO role_permissions (role_key, permission) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, p]);
    }
}

router.post('/', async (req, res) => {
    const f = readForm(req.body);
    const blank = { key: '', is_admin: false, is_system: false, ...f };
    if (!f.name) return res.status(400).render('roles/form', { role: blank, groups: PERMISSION_GROUPS, error: 'Give the role a name.' });
    if (!f.permissions.length) return res.status(400).render('roles/form', { role: blank, groups: PERMISSION_GROUPS, error: 'Tick at least one privilege.' });
    let key = f.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'role';
    const taken = (await pool.query('SELECT key FROM roles WHERE key LIKE $1', [key + '%'])).rows.map((r) => r.key);
    if (taken.includes(key)) { let n = 2; while (taken.includes(`${key}_${n}`)) n++; key = `${key}_${n}`; }
    const clash = (await pool.query('SELECT 1 FROM roles WHERE lower(name) = lower($1)', [f.name])).rows.length;
    if (clash) return res.status(400).render('roles/form', { role: blank, groups: PERMISSION_GROUPS, error: 'A role with that name already exists.' });

    await pool.query('INSERT INTO roles (key, name, description, limited_to_classes) VALUES ($1, $2, $3, $4)', [key, f.name, f.description, f.limited_to_classes]);
    await savePermissions(key, f.permissions);
    await logAction(req, 'create', 'role', null, f.name, { privileges: { before: '', after: f.permissions.join(', ') } });
    res.redirect('/roles?saved=1');
});

router.post('/:key', async (req, res) => {
    const role = (await loadRoles()).find((r) => r.key === req.params.key);
    if (!role) return res.status(404).render('error', { message: 'Role not found.' });
    const f = readForm(req.body);
    const back = { ...role, ...f };
    if (!f.name) return res.status(400).render('roles/form', { role: back, groups: PERMISSION_GROUPS, error: 'Give the role a name.' });
    if (!role.is_admin && !f.permissions.length) return res.status(400).render('roles/form', { role: back, groups: PERMISSION_GROUPS, error: 'Tick at least one privilege.' });
    const clash = (await pool.query('SELECT 1 FROM roles WHERE lower(name) = lower($1) AND key <> $2', [f.name, role.key])).rows.length;
    if (clash) return res.status(400).render('roles/form', { role: back, groups: PERMISSION_GROUPS, error: 'A role with that name already exists.' });

    await pool.query('UPDATE roles SET name = $1, description = $2, limited_to_classes = $3 WHERE key = $4',
        [f.name, f.description, role.is_admin ? false : f.limited_to_classes, role.key]);
    // The Administrator role always has every privilege; its list is not edited.
    if (!role.is_admin) await savePermissions(role.key, f.permissions);
    await logAction(req, 'update', 'role', null, f.name, {
        privileges: { before: role.permissions.join(', '), after: role.is_admin ? 'all' : f.permissions.join(', ') },
    });
    res.redirect('/roles?saved=1');
});

router.post('/:key/delete', async (req, res) => {
    const role = (await pool.query('SELECT * FROM roles WHERE key = $1', [req.params.key])).rows[0];
    if (!role) return res.status(404).render('error', { message: 'Role not found.' });
    if (role.is_system) return res.status(400).render('error', { message: 'The built-in roles cannot be deleted.' });
    const inUse = (await pool.query('SELECT COUNT(*)::int AS c FROM users WHERE role = $1', [role.key])).rows[0].c;
    if (inUse) return res.status(400).render('error', { message: `This role is given to ${inUse} user(s). Move them to another role first.` });
    await pool.query('DELETE FROM roles WHERE key = $1', [role.key]);
    await logAction(req, 'delete', 'role', null, role.name);
    res.redirect('/roles?saved=1');
});

module.exports = router;
