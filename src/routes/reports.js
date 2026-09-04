const express = require('express');
const pool = require('../db/pool');
const { sendReport } = require('../services/reports');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);
router.use(requireRole('admin', 'office_staff'));

router.get('/', (req, res) => {
    res.render('reports/index');
});

// ---------- 1. Students ----------
router.get('/students', async (req, res) => {
    const { status, date_from, date_to, format } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;
    if (status) { conditions.push(`status = $${i++}`); params.push(status); }
    if (date_from) { conditions.push(`created_at >= $${i++}`); params.push(date_from); }
    if (date_to) { conditions.push(`created_at <= $${i++}`); params.push(date_to + ' 23:59:59'); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
        `SELECT student_number, full_name, class, status, parent_full_name, parent_phone, created_at
         FROM students ${where} ORDER BY created_at DESC`,
        params
    );

    const columns = ['Student #', 'Name', 'Class', 'Status', 'Guardian', 'Phone', 'Date Registered'];
    const rows = result.rows.map(r => [
        r.student_number || '', r.full_name, r.class || '', r.status,
        r.parent_full_name || '', r.parent_phone || '', new Date(r.created_at).toLocaleDateString(),
    ]);

    if (format) {
        return sendReport(res, format, 'Students Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Students Report', columns, rows, backLink: '/reports', queryString: buildQueryString(req.query) });
});

// ---------- 2. Applications ----------
router.get('/applications', async (req, res) => {
    const { status, date_from, date_to, format } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;
    if (status) { conditions.push(`status = $${i++}`); params.push(status); }
    if (date_from) { conditions.push(`created_at >= $${i++}`); params.push(date_from); }
    if (date_to) { conditions.push(`created_at <= $${i++}`); params.push(date_to + ' 23:59:59'); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
        `SELECT reference, child_full_name, parent_full_name, parent_email, status, created_at
         FROM applications ${where} ORDER BY created_at DESC`,
        params
    );

    const columns = ['Reference', 'Child', 'Parent', 'Parent Email', 'Status', 'Date Received'];
    const rows = result.rows.map(r => [
        r.reference, r.child_full_name, r.parent_full_name || '', r.parent_email || '',
        r.status, new Date(r.created_at).toLocaleDateString(),
    ]);

    if (format) {
        return sendReport(res, format, 'Applications Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Applications Report', columns, rows, backLink: '/reports', queryString: buildQueryString(req.query) });
});

// ---------- 3. Outstanding Balances ----------
router.get('/outstanding-balances', async (req, res) => {
    const { format } = req.query;
    const result = await pool.query(`
        SELECT s.student_number, s.full_name, s.class, s.parent_full_name, s.parent_phone,
            COALESCE(SUM(ili.amount), 0) - COALESCE(pay.total_paid, 0) AS balance
        FROM students s
        JOIN invoices i ON i.student_id = s.id AND i.status != 'Cancelled'
        JOIN invoice_line_items ili ON ili.invoice_id = i.id
        LEFT JOIN (
            SELECT inv.student_id, SUM(p.amount) AS total_paid
            FROM payments p JOIN invoices inv ON inv.id = p.invoice_id
            WHERE inv.status != 'Cancelled'
            GROUP BY inv.student_id
        ) pay ON pay.student_id = s.id
        GROUP BY s.id, s.student_number, s.full_name, s.class, s.parent_full_name, s.parent_phone, pay.total_paid
        HAVING COALESCE(SUM(ili.amount), 0) - COALESCE(pay.total_paid, 0) > 0
        ORDER BY balance DESC
    `);

    const columns = ['Student #', 'Name', 'Class', 'Guardian', 'Phone', 'Balance Owing'];
    const rows = result.rows.map(r => [
        r.student_number || '', r.full_name, r.class || '', r.parent_full_name || '', r.parent_phone || '',
        `$${parseFloat(r.balance).toFixed(2)}`,
    ]);

    if (format) {
        return sendReport(res, format, 'Outstanding Balances Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Outstanding Balances Report', columns, rows, backLink: '/reports', queryString: '' });
});

// ---------- 4. Attendance ----------
router.get('/attendance', async (req, res) => {
    const { class: className, date_from, date_to, format } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;
    if (className) { conditions.push(`ar.class = $${i++}`); params.push(className); }
    if (date_from) { conditions.push(`ar.date >= $${i++}`); params.push(date_from); }
    if (date_to) { conditions.push(`ar.date <= $${i++}`); params.push(date_to); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
        `SELECT s.student_number, s.full_name, ar.class, ar.date, ar.status, ar.recorded_by_name
         FROM attendance_records ar JOIN students s ON s.id = ar.student_id
         ${where} ORDER BY ar.date DESC, s.full_name`,
        params
    );

    const columns = ['Student #', 'Name', 'Class', 'Date', 'Status', 'Recorded By'];
    const rows = result.rows.map(r => [
        r.student_number || '', r.full_name, r.class, new Date(r.date).toLocaleDateString(), r.status, r.recorded_by_name,
    ]);

    if (format) {
        return sendReport(res, format, 'Attendance Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Attendance Report', columns, rows, backLink: '/reports', queryString: buildQueryString(req.query) });
});

// ---------- 5. Users ----------
router.get('/users', requireRole('admin'), async (req, res) => {
    const { format } = req.query;
    const users = (await pool.query(
        'SELECT email, display_name, role, is_active, locked_at, created_at FROM users ORDER BY display_name'
    )).rows;
    const classRows = (await pool.query('SELECT user_id, class FROM teacher_classes')).rows;
    const classesByUser = {};
    classRows.forEach(r => { if (!classesByUser[r.user_id]) classesByUser[r.user_id] = []; classesByUser[r.user_id].push(r.class); });

    const usersWithId = (await pool.query('SELECT id, email FROM users')).rows;
    const idByEmail = {};
    usersWithId.forEach(u => { idByEmail[u.email] = u.id; });

    const columns = ['Name', 'Email', 'Role', 'Assigned Classes', 'Status', 'Date Created'];
    const rows = users.map(u => [
        u.display_name, u.email, u.role,
        (classesByUser[idByEmail[u.email]] || []).join(', '),
        u.locked_at ? 'Locked' : (u.is_active ? 'Active' : 'Deactivated'),
        new Date(u.created_at).toLocaleDateString(),
    ]);

    if (format) {
        return sendReport(res, format, 'Users Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Users Report', columns, rows, backLink: '/reports', queryString: '' });
});

function buildQueryString(query) {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => { if (k !== 'format' && v) params.append(k, v); });
    return params.toString();
}

module.exports = router;
